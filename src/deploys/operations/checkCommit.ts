import { join } from '@std/path';
import { operation, Rejection, type RejectionError } from '@/core/operation.ts';
import {
  type Definition,
  originRejection,
  type Recorder,
  refusalWith,
} from '@/deploys/lib/checks.ts';
import { resolveRef } from '@/deploys/queries/resolveRef.ts';
import { deployTagPattern, isDeployTag } from '@/deploys/lib/tags.ts';
import type { Git } from '@/git/lib/client.ts';
import { FetchCommitOnOrigin } from '@/git/operations/fetchCommitOnOrigin.ts';
import { FetchCommitReachable } from '@/git/operations/fetchCommitReachable.ts';
import { FetchDescription } from '@/git/operations/fetchDescription.ts';
import { FetchFileMode } from '@/git/operations/fetchFileMode.ts';
import { FetchFolderExists } from '@/git/operations/fetchFolderExists.ts';
import { FetchOrigin } from '@/git/operations/fetchOrigin.ts';
import { FetchStatus } from '@/git/operations/fetchStatus.ts';
import { ListLocalTagsHolding } from '@/git/operations/listLocalTagsHolding.ts';
import { ListOriginTags } from '@/git/operations/listOriginTags.ts';

// `note` is what a passing check could not settle.
export type Check = { name: string; error: RejectionError | null; note?: string };

export type Inspection = {
  checks: Check[];
  // What keeps the working tree from being clean, one `XY path` entry each.
  changes: string[];
  commit: string | null;
  version: string | null;
  command: string[] | null;
  repository: string;
  // The folder the script runs from, relative to the top of the repository.
  folder: string;
  timeoutSeconds: number | null;
  environmentFiles: string[];
  // Never shown, stored or traced: only `ace deploy` reads this, to hand it to the script.
  values: Record<string, string>;
  // The first failed check, with the tool's own words or the files in the way.
  refusal: Rejection | null;
};

const unconfirmedTag =
  'only a local tag reaches it, and that cannot be confirmed without the network; ace deploy will confirm it against origin';

export type CheckCommitInput = {
  git: Git;
  root: string;
  ref: string;
  definition: Definition | undefined;
  inspection: Inspection;
  record: Recorder;
  // `ace deploy` fetches origin; the plan does not.
  fetching: boolean;
  // Whether to stop after the check just recorded.
  stopped: () => boolean;
};

/**
 * Deploys.CheckCommit: every check that looks at the checkout or the commit a deploy runs from, in
 * this order: the working tree is clean, origin was fetched (only with `fetching`), the ref
 * resolves to a commit, a tag is the same on origin, the commit is on origin, and the commit holds
 * the folder and the script. Each check goes to `record` with what it found, and it stops as soon
 * as `stopped` says so. Nothing it finds is raised: the caller decides what a failed check means.
 *
 * @returns Nothing: the changes in the way, the commit and its version are set on `inspection`.
 * @error What Git refuses passes through, a cancelled fetch included. A failed check is recorded,
 *   not raised: `deploy_tree_dirty`, `deploy_fetch_failed`, `deploy_ref_invalid`,
 *   `deploy_ref_unresolved`, `deploy_ref_ambiguous`, `deploy_branch_differs`,
 *   `deploy_commit_unpublished`, `deploy_tag_differs`, `deploy_folder_missing` (`folder`),
 *   `deploy_script_missing` (`script`), `deploy_script_not_executable` (`script`).
 */
export const CheckCommit = operation({
  name: 'Deploys.CheckCommit',
  process,
});

async function process(checks: CheckCommitInput): Promise<void> {
  const { git, root, ref, definition, inspection, record, fetching, stopped } = checks;
  const dirty = await FetchStatus.execute({ git, path: root });

  inspection.changes = dirty;

  record(
    'working tree is clean',
    dirty.length ? 'deploy_tree_dirty' : null,
    refusalWith('deploy_tree_dirty', dirty.join('\n')),
  );

  if (stopped()) {
    return;
  }

  let originTags: Map<string, string> | null = null;

  if (fetching) {
    originTags = await readOrigin(git, root, record);

    if (stopped()) {
      return;
    }
  }

  const { commit, error, tag } = await resolveRef({ git, root, ref });

  record('ref resolves to a commit', error);

  if (stopped() || !commit) {
    return;
  }

  if (tag && originTags) {
    const held = originTags.get(tag);

    record('tag is the same on origin', held && held !== commit ? 'deploy_tag_differs' : null);

    if (stopped()) {
      return;
    }
  }

  await checkPublished(checks, commit, originTags);

  if (stopped()) {
    return;
  }

  inspection.version = await FetchDescription.execute({
    git,
    path: root,
    commit,
    exclude: [deployTagPattern],
  });

  inspection.commit = commit;

  if (definition) {
    await checkContents({ ...checks, definition, commit });
  }
}

// What a commit has to hold for the deploy to run from it.
async function checkContents(
  input: CheckCommitInput & { definition: Definition; commit: string },
): Promise<void> {
  const { git, root, definition, inspection, record, commit } = input;

  const { folder } = inspection;

  if (folder) {
    const present = await FetchFolderExists.execute({ git, path: root, commit, folder });

    record('folder exists at the commit', present ? null : { id: 'deploy_folder_missing', folder });

    if (!present) {
      return;
    }
  }

  if (definition.script === undefined) {
    return;
  }

  const script = definition.script.replace(/^\.\//, '');
  const mode = await FetchFileMode.execute({ git, path: root, commit, file: join(folder, script) });

  if (mode === null) {
    record('script exists at the commit', { id: 'deploy_script_missing', script });
  } else {
    record(
      'script is executable at the commit',
      mode === '100644' ? { id: 'deploy_script_not_executable', script } : null,
    );
  }
}

// The fetch and origin's tags, read once. Either failing is the same refusal: what is published
// cannot be told. Null when it failed.
async function readOrigin(
  git: Git,
  root: string,
  record: Recorder,
): Promise<Map<string, string> | null> {
  try {
    await FetchOrigin.execute({ git, path: root });

    const read = await ListOriginTags.execute({ git, path: root });

    record('origin was fetched', null);

    return read;
  } catch (error) {
    if (!(error instanceof Rejection) || error.errors[0].id === 'operation_cancelled') {
      throw error;
    }

    record(
      'origin was fetched',
      'deploy_fetch_failed',
      originRejection(error, 'deploy_fetch_failed'),
    );

    return null;
  }
}

// A commit from a deleted branch would stay deployable for as long as a deploy tag names it.
async function publishedByTag(
  git: Git,
  root: string,
  commit: string,
  originTags: Map<string, string> | null,
): Promise<boolean> {
  if (originTags) {
    const commits = [...originTags].flatMap(nonDeployCommit);

    return FetchCommitReachable.execute({ git, path: root, commit, commits });
  }

  const held = await ListLocalTagsHolding.execute({ git, path: root, commit });

  return held.some(isNotDeployTag);
}

// Published means a branch or a tag of origin reaches the commit, and a deploy tag does not count.
// Without `originTags` this is a plan, which has only the local tags to go by and says what it
// could not confirm.
async function checkPublished(
  input: CheckCommitInput,
  commit: string,
  originTags: Map<string, string> | null,
): Promise<void> {
  const { git, root, inspection, record } = input;

  const name = 'commit is on origin';

  if (await FetchCommitOnOrigin.execute({ git, path: root, commit })) {
    record(name, null);

    return;
  }

  const tagged = await publishedByTag(git, root, commit, originTags);

  if (tagged && !originTags) {
    inspection.checks.push({ name, error: null, note: unconfirmedTag });
  } else {
    record(name, tagged ? null : 'deploy_commit_unpublished');
  }
}

function isNotDeployTag(name: string): boolean {
  return !isDeployTag(name);
}

function nonDeployCommit([name, tagged]: [string, string]): string[] {
  return isDeployTag(name) ? [] : [tagged];
}
