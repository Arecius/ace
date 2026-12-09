import { resolve } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { originRejection, sourceFolder } from '@/deploys/lib/checks.ts';
import { checkoutOf } from '@/deploys/queries/checkoutOf.ts';
import {
  type DeployResult,
  deployTagPattern,
  deployTagPrefix,
  deployTagTimeoutMs,
  parseDeployTag,
  pendingDeployTagPrefix,
  pendingTagName,
  pushTagCommand,
} from '@/deploys/lib/tags.ts';
import type { Git } from '@/git/lib/client.ts';
import { DeleteRef } from '@/git/operations/deleteRef.ts';
import { FetchDescription } from '@/git/operations/fetchDescription.ts';
import { FetchOriginUrl } from '@/git/operations/fetchOriginUrl.ts';
import { ListLocalTags } from '@/git/operations/listLocalTags.ts';
import { ListOriginTags } from '@/git/operations/listOriginTags.ts';
import { ListRefs } from '@/git/operations/listRefs.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type ListInput = { git: Git; context: ResolveOutput; environment?: string };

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
export const List = operation({
  name: 'Deploys.List',
  validate,

  process,
});

function validate({ context, environment }: ListInput): void {
  if (environment && !Object.hasOwn(context.manifest.deploy, environment)) {
    reject('deploy_environment_unknown');
  }
}

async function process({ git, context, environment }: ListInput): Promise<DeployHistory> {
  const environments = environment ? [environment] : Object.keys(context.manifest.deploy);

  // `tags: push` reads origin, `tags: local` this checkout's tags, `tags: off` nothing. Origin
  // also lists the environments ace.yaml no longer names, as it always has.
  const pushed = environments.filter((name) => context.manifest.deploy[name].tags === 'push');
  const local = environments.filter((name) => context.manifest.deploy[name].tags === 'local');

  const notPushed = Object.keys(context.manifest.deploy).filter(
    (name) => context.manifest.deploy[name].tags !== 'push',
  );

  const merged: DeployHistory = { deploys: [], skipped: 0, pending: [] };
  const fromOrigin = pushed.length ? await repositoriesOf(git, context, pushed) : [];

  for (const repository of fromOrigin) {
    const history = await publishedHistory(git, repository, fromOrigin, { environment, notPushed });

    merged.deploys.push(
      ...history.deploys.filter((entry) => inPushed({ environment, notPushed }, entry)),
    );

    merged.pending.push(
      ...history.pending.filter((entry) => inPushed({ environment, notPushed }, entry)),
    );

    merged.skipped += history.skipped;
  }

  const fromHere = local.length ? await repositoriesOf(git, context, local) : [];

  for (const repository of fromHere) {
    const tags = await ListLocalTags.execute({ git, path: repository, prefix: deployTagPrefix });
    const entries = await entriesOf(git, repository, tags);

    merged.deploys.push(...entries.deploys.filter((entry) => local.includes(entry.environment)));
    merged.skipped += entries.skipped;
  }

  return {
    deploys: merged.deploys.sort(newestFirst),
    skipped: merged.skipped,
    pending: merged.pending.sort(newestFirst),
  };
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

// What tells two origins apart. A relative URL means another place from each checkout, and a
// checkout whose URL cannot be read stands for itself, so that reading its tags reports why.
async function originOf(git: Git, checkout: string): Promise<string> {
  let url: string;

  try {
    url = await FetchOriginUrl.execute({ git, path: checkout });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return checkout;
  }

  return url.startsWith('.') ? resolve(checkout, url) : url;
}

// One repository's history as origin has it. When origin cannot say, the rejection carries what
// is pending in every repository asked.
async function publishedHistory(
  git: Git,
  repository: string,
  repositories: string[],
  selection: { environment?: string; notPushed: string[] },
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
        pendingDeploys: await pendingWithoutOrigin(git, repositories, selection),
      },
      details: error.details,
    });
  }
}

async function readRepository(git: Git, repository: string): Promise<DeployHistory> {
  let tags: Map<string, string>;

  try {
    tags = await ListOriginTags.execute({
      git,
      path: repository,
      pattern: deployTagPattern,
      timeoutMs: deployTagTimeoutMs,
      noPrompts: true,
    });
  } catch (error) {
    if (!(error instanceof Rejection) || error.errors[0].id === 'operation_cancelled') {
      throw error;
    }

    throw originRejection(error, 'deploy_history_unreachable');
  }

  const pending = await readPending(git, repository, tags);
  const entries = await entriesOf(git, repository, tags);

  return { ...entries, pending };
}

// The deploys whose tag push failed, kept in this repository. With origin's tags, those origin
// already has are dropped: origin is the history, and the local record has done its job.
async function readPending(
  git: Git,
  repository: string,
  onOrigin: Map<string, string> | null,
): Promise<PendingEntry[]> {
  const pending = await ListRefs.execute({
    git,
    path: repository,
    prefix: pendingDeployTagPrefix,
  });

  const versions = new Map<string, string | null>();
  const entries: PendingEntry[] = [];

  for (const [ref, commit] of pending) {
    const tag = pendingTagName(ref);
    const parsed = parseDeployTag(tag);

    if (onOrigin?.has(tag)) {
      try {
        await DeleteRef.execute({ git, path: repository, ref });
      } catch (error) {
        if (!(error instanceof Rejection)) {
          throw error;
        }
      }
    } else if (parsed) {
      const version = await versionOf(git, repository, versions, commit);
      const push = pushTagCommand(repository, commit, tag);

      entries.push({ ...parsed, commit, version, tag, push });
    }
  }

  return entries;
}

// The `git describe` version of each commit, asked once per commit. Null for a commit Git cannot
// describe; only a cancel is a rejection.
async function versionOf(
  git: Git,
  repository: string,
  versions: Map<string, string | null>,
  commit: string,
): Promise<string | null> {
  if (!versions.has(commit)) {
    try {
      versions.set(
        commit,
        await FetchDescription.execute({
          git,
          path: repository,
          commit,
          exclude: [deployTagPattern],
        }),
      );
    } catch (error) {
      if (!(error instanceof Rejection) || error.errors[0].id === 'operation_cancelled') {
        throw error;
      }

      versions.set(commit, null);
    }
  }

  return versions.get(commit) ?? null;
}

// The deploys these tags name, with each commit's version; names Ace cannot read are counted.
async function entriesOf(
  git: Git,
  repository: string,
  tags: Map<string, string>,
): Promise<{ deploys: DeployEntry[]; skipped: number }> {
  const found: { deploys: DeployEntry[]; skipped: number } = { deploys: [], skipped: 0 };
  const versions = new Map<string, string | null>();

  for (const [tag, commit] of tags) {
    const parsed = parseDeployTag(tag);

    if (parsed) {
      found.deploys.push({
        ...parsed,
        commit,
        version: await versionOf(git, repository, versions, commit),
        tag,
      });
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
  selection: { environment?: string; notPushed: string[] },
): Promise<PendingEntry[]> {
  const entries: PendingEntry[] = [];

  for (const repository of repositories) {
    try {
      entries.push(
        ...(await readPending(git, repository, null)).filter((entry) => inPushed(selection, entry)),
      );
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }
    }
  }

  return entries.sort(newestFirst);
}

function inPushed(
  selection: { environment?: string; notPushed: string[] },
  entry: DeployEntry,
): boolean {
  return (
    (!selection.environment || entry.environment === selection.environment) &&
    !selection.notPushed.includes(entry.environment)
  );
}

function newestFirst(left: DeployEntry, right: DeployEntry): number {
  return right.startedAt.localeCompare(left.startedAt);
}
