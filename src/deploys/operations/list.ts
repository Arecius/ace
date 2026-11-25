import { resolve } from '@std/path';
import { operation, reject, Rejection, unwrap, attempt } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { checkoutOf, originRejection, sourceFolder } from '@/deploys/lib/checks.ts';
import { type DeployResult, parseDeployTag, pushTagCommand } from '@/deploys/tags.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type ListInput = { context: ResolveOutput; environment?: string };

type DeployEntry = {
  startedAt: string;
  environment: string;
  result: DeployResult;
  commit: string;
  // Null when the commit is not in this checkout.
  version: string | null;
  tag: string;
};

// A deploy whose tag never reached origin, with the command that pushes it.
type PendingEntry = DeployEntry & { push: string };

export type DeployHistory = {
  deploys: DeployEntry[];
  // Tags under `deploy/` whose names Ace cannot read.
  skipped: number;
  pending: PendingEntry[];
};

const newestFirst = (left: DeployEntry, right: DeployEntry) =>
  right.startedAt.localeCompare(left.startedAt);

/**
 * Deploys.List: the deploys of one environment, or of all. Origin is the history: every machine
 * sees the same one, and local tags never count. The only local addition is the deploys whose tag
 * push failed, shown apart, and still shown when origin cannot be reached, though that stays a
 * failure.
 *
 * @returns The deploys and the pending ones, newest first, and how many tags could not be read.
 * @error `deploy_environment_unknown`: the environment is not in ace.yaml.
 * @error `deploy_repository_missing`: an environment's folder is no Git checkout.
 * @error `deploy_history_unreachable`: origin's tags could not be read; what is pending here goes
 *   in the field `pendingDeploys`.
 * @error What Git refuses passes through.
 */
export function createList({ git, trace }: { git: Git; trace: Trace }) {
  return operation({
    name: 'Deploys.List',
    trace,
    validate,

    async process({ context, environment }: ListInput): Promise<DeployHistory> {
      const environments = environment ? [environment] : Object.keys(context.manifest.deploy);

      const withTags = (mode: string) =>
        environments.filter((name) => context.manifest.deploy[name].tags === mode);

      // `tags: push` reads origin, `tags: local` this checkout's tags, `tags: off` nothing. Origin
      // also lists the environments ace.yaml no longer names, as it always has.
      const pushed = withTags('push');
      const local = withTags('local');

      const notPushed = Object.keys(context.manifest.deploy).filter(
        (name) => context.manifest.deploy[name].tags !== 'push',
      );

      const asked = (entry: DeployEntry) => !environment || entry.environment === environment;

      const inPushed = (entry: DeployEntry) =>
        asked(entry) && !notPushed.includes(entry.environment);

      const inLocal = (entry: DeployEntry) => local.includes(entry.environment);
      const merged: DeployHistory = { deploys: [], skipped: 0, pending: [] };
      const fromOrigin = pushed.length ? await repositoriesOf(git, context, pushed) : [];

      for (const repository of fromOrigin) {
        const history = await publishedHistory(repository, fromOrigin, inPushed);

        merged.deploys.push(...history.deploys.filter(inPushed));
        merged.pending.push(...history.pending.filter(inPushed));
        merged.skipped += history.skipped;
      }

      const fromHere = local.length ? await repositoriesOf(git, context, local) : [];

      for (const repository of fromHere) {
        const tags = await git.localDeployTags(repository);
        const entries = await entriesOf(git, repository, tags);

        merged.deploys.push(...entries.deploys.filter(inLocal));
        merged.skipped += entries.skipped;
      }

      return {
        deploys: merged.deploys.sort(newestFirst),
        skipped: merged.skipped,
        pending: merged.pending.sort(newestFirst),
      };
    },
  });

  function validate({ context, environment }: ListInput): void {
    if (environment && !Object.hasOwn(context.manifest.deploy, environment)) {
      reject('deploy_environment_unknown');
    }
  }

  // One repository's history as origin has it. When origin cannot say, the rejection carries what
  // is pending in every repository asked.
  async function publishedHistory(
    repository: string,
    repositories: string[],
    keep: (entry: DeployEntry) => boolean,
  ): Promise<DeployHistory> {
    try {
      return await readRepository(git, repository);
    } catch (error) {
      if (!(error instanceof Rejection) || error.errors[0].id !== 'deploy_history_unreachable') {
        throw error;
      }

      throw new Rejection(error.errors, {
        fields: {
          ...error.fields,
          pendingDeploys: await pendingWithoutOrigin(git, repositories, keep),
        },
        details: error.details,
      });
    }
  }
}

// What tells two origins apart. A relative URL means another place from each checkout, and a
// checkout whose URL cannot be read stands for itself, so that reading its tags reports why.
async function originOf(git: Git, checkout: string): Promise<string> {
  const url = await attempt(null, () => git.originUrl(checkout));

  if (!url.success) {
    return checkout;
  }

  return url.data.startsWith('.') ? resolve(checkout, url.data) : url.data;
}

// One checkout for each origin behind these environments: two of one origin read the same tags.
async function repositoriesOf(
  git: Git,
  context: ResolveOutput,
  environments: string[],
): Promise<string[]> {
  const repositories = new Map<string, string>();

  for (const environment of environments) {
    const definition = context.manifest.deploy[environment];

    const root = await checkoutOf(
      git,
      sourceFolder(context, definition),
      Boolean(definition.repository),
    );

    if (root === null) {
      return reject('deploy_repository_missing');
    }

    const origin = await originOf(git, root);

    if (!repositories.has(origin)) {
      repositories.set(origin, root);
    }
  }

  return [...repositories.values()];
}

// The `git describe` version of each commit, asked once per commit. Null for a commit Git cannot
// describe; only a cancel is a rejection.
function createVersions(git: Git, repository: string) {
  const versions = new Map<string, string | null>();

  return async (commit: string): Promise<string | null> => {
    if (!versions.has(commit)) {
      const version = await attempt(null, () => git.describe(repository, commit));

      if (!version.success && version.errors[0].id === 'operation_cancelled') {
        return unwrap(version);
      }

      versions.set(commit, version.success ? version.data : null);
    }

    return versions.get(commit) ?? null;
  };
}

// The deploys whose tag push failed, kept in this repository. With origin's tags, those origin
// already has are dropped: origin is the history, and the local record has done its job.
async function readPending(
  git: Git,
  repository: string,
  onOrigin: Map<string, string> | null,
): Promise<PendingEntry[]> {
  const pending = await git.pendingTags(repository);
  const versionOf = createVersions(git, repository);
  const entries: PendingEntry[] = [];

  for (const [tag, commit] of pending) {
    const parsed = parseDeployTag(tag);

    if (onOrigin?.has(tag)) {
      await attempt(null, () => git.dropPendingTag(repository, tag));
    } else if (parsed) {
      const version = await versionOf(commit);
      const push = pushTagCommand(repository, commit, tag);

      entries.push({ ...parsed, commit, version, tag, push });
    }
  }

  return entries;
}

async function readRepository(git: Git, repository: string): Promise<DeployHistory> {
  const read = await attempt(null, () => git.deployTags(repository));

  if (!read.success && read.errors[0].id !== 'operation_cancelled') {
    throw originRejection(read, 'deploy_history_unreachable');
  }

  const tags = unwrap(read);
  const pending = await readPending(git, repository, tags);
  const entries = await entriesOf(git, repository, tags);

  return { ...entries, pending };
}

// The deploys these tags name, with each commit's version; names Ace cannot read are counted.
async function entriesOf(
  git: Git,
  repository: string,
  tags: Map<string, string>,
): Promise<{ deploys: DeployEntry[]; skipped: number }> {
  const found: { deploys: DeployEntry[]; skipped: number } = { deploys: [], skipped: 0 };
  const versionOf = createVersions(git, repository);

  for (const [tag, commit] of tags) {
    const parsed = parseDeployTag(tag);

    if (parsed) {
      found.deploys.push({ ...parsed, commit, version: await versionOf(commit), tag });
    } else {
      found.skipped += 1;
    }
  }

  return found;
}

// What is recorded here when origin cannot say what it has: nothing is dropped. A repository whose
// record cannot be read adds nothing.
async function pendingWithoutOrigin(
  git: Git,
  repositories: string[],
  keep: (entry: DeployEntry) => boolean,
): Promise<PendingEntry[]> {
  const entries: PendingEntry[] = [];

  for (const repository of repositories) {
    try {
      entries.push(...(await readPending(git, repository, null)).filter(keep));
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }
    }
  }

  return entries.sort(newestFirst);
}
