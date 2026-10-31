import { resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { checkoutOf, originFailure, sourceFolder } from '@/deploys/checks.ts';
import { type DeployResult, parseDeployTag } from '@/deploys/tags.ts';
import type { Git } from '@/infrastructure/git.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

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

export type DeployHistory = {
  deploys: DeployEntry[];
  // Tags under `deploy/` whose names Ace cannot read.
  skipped: number;
};

// What tells two origins apart. A relative URL means another place from each checkout, and a
// checkout whose URL cannot be read stands for itself, so that reading its tags reports why.
async function originOf(git: Git, checkout: string): Promise<string> {
  const url = await git.originUrl(checkout);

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
): Promise<OperationResult<string[]>> {
  const repositories = new Map<string, string>();

  for (const environment of environments) {
    const definition = context.manifest.deploy[environment];

    const root = await checkoutOf(
      git,
      sourceFolder(context, definition),
      Boolean(definition.repository),
    );

    if (!root.success) {
      return root;
    }

    if (root.data === null) {
      return fail('deploy_repository_missing');
    }

    const origin = await originOf(git, root.data);

    if (!repositories.has(origin)) {
      repositories.set(origin, root.data);
    }
  }

  return succeed([...repositories.values()]);
}

async function readRepository(
  git: Git,
  repository: string,
): Promise<OperationResult<DeployHistory>> {
  const tags = await git.deployTags(repository);

  if (!tags.success) {
    return tags.errors[0] === 'operation_cancelled'
      ? tags
      : originFailure(tags, 'deploy_history_unreachable');
  }

  const history: DeployHistory = { deploys: [], skipped: 0 };
  const versions = new Map<string, string | null>();

  for (const [tag, commit] of tags.data) {
    const parsed = parseDeployTag(tag);

    if (parsed) {
      if (!versions.has(commit)) {
        const version = await git.describe(repository, commit);

        if (!version.success && version.errors[0] === 'operation_cancelled') {
          return version;
        }

        versions.set(commit, version.success ? version.data : null);
      }

      history.deploys.push({ ...parsed, commit, version: versions.get(commit) ?? null, tag });
    } else {
      history.skipped += 1;
    }
  }

  return succeed(history);
}

// Origin is the only source: every machine sees the same history, and a failure to reach it stops
// here rather than fall back to the local tags.
export function createList({ git, trace }: { git: Git; trace: Trace }) {
  return operation<ListInput, DeployHistory>(
    'Deploys.List',
    trace,
    async ({ context, environment }) => {
      if (environment && !Object.hasOwn(context.manifest.deploy, environment)) {
        return fail('deploy_environment_unknown');
      }

      const environments = environment ? [environment] : Object.keys(context.manifest.deploy);
      const repositories = await repositoriesOf(git, context, environments);

      if (!repositories.success) {
        return repositories;
      }

      const merged: DeployHistory = { deploys: [], skipped: 0 };

      for (const repository of repositories.data) {
        const history = await readRepository(git, repository);

        if (!history.success) {
          return history;
        }

        merged.deploys.push(...history.data.deploys);
        merged.skipped += history.data.skipped;
      }

      const deploys = merged.deploys
        .filter((entry) => !environment || entry.environment === environment)
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt));

      return succeed({ deploys, skipped: merged.skipped });
    },
  );
}
