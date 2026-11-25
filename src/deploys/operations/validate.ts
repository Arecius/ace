import { join, relative } from '@std/path';
import {
  attempt,
  operation,
  Rejection,
  type RejectionError,
  rejectionError,
  unwrap,
} from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import {
  checkoutOf,
  commandOf,
  type Definition,
  originRejection,
  readEnvironment,
  type Recorder,
  refusalWith,
  resolveRef,
  sourceFolder,
} from '@/deploys/lib/checks.ts';
import { isDeployTag } from '@/deploys/tags.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

export type InspectInput = {
  context: ResolveOutput;
  environment: string;
  ref: string;
  forwarded: string[];
};

type ValidateInput = InspectInput & {
  // `ace deploy` fetches and stops at the first failure; the plan does neither.
  fetching: boolean;
};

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

type CommitChecks = {
  git: Git;
  root: string;
  ref: string;
  definition: Definition | undefined;
  inspection: Inspection;
  record: Recorder;
};

// What a commit has to hold for the deploy to run from it.
async function checkContents({
  git,
  root,
  definition,
  inspection,
  record,
  commit,
}: CommitChecks & { definition: Definition; commit: string }): Promise<void> {
  const { folder } = inspection;

  if (folder) {
    const present = await git.folderExists(root, commit, folder);

    record('folder exists at the commit', present ? null : { id: 'deploy_folder_missing', folder });

    if (!present) {
      return;
    }
  }

  if (definition.script === undefined) {
    return;
  }

  const script = definition.script.replace(/^\.\//, '');
  const mode = await git.fileMode(root, commit, join(folder, script));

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
  const fetched = await attempt(null, () => git.fetchOrigin(root));
  const tags = fetched.success ? await attempt(null, () => git.originTags(root)) : fetched;

  if (tags.success || tags.errors[0].id === 'operation_cancelled') {
    const read = unwrap(tags);

    record('origin was fetched', null);

    return read;
  }

  record('origin was fetched', 'deploy_fetch_failed', originRejection(tags, 'deploy_fetch_failed'));

  return null;
}

// A commit from a deleted branch would stay deployable for as long as a deploy tag names it.
async function publishedByTag(
  git: Git,
  root: string,
  commit: string,
  originTags: Map<string, string> | null,
): Promise<boolean> {
  if (originTags) {
    const commits = [...originTags].flatMap(([name, tagged]) =>
      isDeployTag(name) ? [] : [tagged],
    );

    return git.reachableFrom(root, commit, commits);
  }

  const held = await git.localTagsHolding(root, commit);

  return held.some((name) => !isDeployTag(name));
}

// Published means a branch or a tag of origin reaches the commit, and a deploy tag does not count.
// Without `originTags` this is a plan, which has only the local tags to go by and says what it
// could not confirm.
async function checkPublished(
  { git, root, inspection, record }: CommitChecks,
  commit: string,
  originTags: Map<string, string> | null,
): Promise<void> {
  const name = 'commit is on origin';

  if (await git.onOrigin(root, commit)) {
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

// Every check that looks at the checkout or the commit, stopping as `stopped` says.
async function checkCommit(
  checks: CommitChecks,
  fetching: boolean,
  stopped: () => boolean,
): Promise<void> {
  const { git, root, ref, definition, inspection, record } = checks;
  const dirty = await git.status(root);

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

  inspection.version = await git.describe(root, commit);
  inspection.commit = commit;

  if (definition) {
    await checkContents({ ...checks, definition, commit });
  }
}

/**
 * Deploys.Validate: runs the checks `ace deploy` and `ace plan deploy` both make, in the same
 * order. With `fetching` (`ace deploy`) it fetches origin and stops at the first failed check,
 * which it raises as it is; without (the plan) it carries on and gives every check, failed ones
 * included, for the caller to report.
 *
 * @returns What the checks found: each check with its identifier, the commit and version, the
 *   command, the folder and the environment variables to pass on.
 * @error With `fetching`, the first check that failed, with the tool's own words or the files in
 *   the way: `deploy_environment_unknown`, `deploy_repository_missing`, `deploy_tree_dirty`,
 *   `deploy_fetch_failed`, `deploy_ref_invalid`, `deploy_ref_unresolved`, `deploy_ref_ambiguous`,
 *   `deploy_branch_differs`, `deploy_tag_differs`, `deploy_commit_unpublished`,
 *   `deploy_folder_missing` (`folder`), `deploy_script_missing` (`script`),
 *   `deploy_script_not_executable` (`script`), `deploy_environment_file_missing` (`file`),
 *   `deploy_environment_file_malformed` (`file`), `deploy_environment_file_unreadable` (`file`),
 *   `deploy_environment_refused` (`variable`), `deploy_environment_value_refused` (`variable`).
 * @error What Git refuses passes through.
 */
export function createValidate({ git, trace }: { git: Git; trace: Trace }) {
  return operation({
    name: 'Deploys.Validate',
    trace,
    validate,
    process: (_input: ValidateInput, inspection) => inspection,
  });

  async function validate({ fetching, ...input }: ValidateInput): Promise<Inspection> {
    const inspection = await inspect({ git, input, fetching });

    if (fetching && inspection.refusal) {
      throw inspection.refusal;
    }

    return inspection;
  }
}

// Runs the checks and gives what they found: each check with its identifier, and the first one
// that failed as `refusal`. It rejects only when Git cannot answer, with Git's own identifier.
async function inspect({
  git,
  input,
  fetching,
}: {
  git: Git;
  input: InspectInput;
  // `ace deploy` fetches and stops at the first failure; the plan does neither.
  fetching: boolean;
}): Promise<Inspection> {
  const { context, environment, ref, forwarded } = input;

  const definition = Object.hasOwn(context.manifest.deploy, environment)
    ? context.manifest.deploy[environment]
    : undefined;

  const folder = sourceFolder(context, definition);

  const inspection: Inspection = {
    checks: [],
    changes: [],
    commit: null,
    version: null,
    command: definition ? commandOf(definition, forwarded) : null,
    repository: folder,
    folder: '',
    timeoutSeconds: definition?.timeoutSeconds ?? null,
    environmentFiles: definition?.environmentFiles ?? [],
    values: {},
    refusal: null,
  };

  const record: Recorder = (name, given, refusal) => {
    const error = given === null ? null : rejectionError(given);

    inspection.checks.push({ name, error });

    if (error) {
      inspection.refusal ??= refusal ?? new Rejection([error]);
    }
  };

  const stopped = () => fetching && inspection.refusal !== null;

  record('environment is declared', definition ? null : 'deploy_environment_unknown');

  if (stopped()) {
    return inspection;
  }

  const root = await checkoutOf(git, folder, Boolean(definition?.repository));

  if (root === null) {
    record('folder is a Git checkout', 'deploy_repository_missing');
  } else {
    inspection.repository = root;
    inspection.folder = relative(root, folder);

    await checkCommit({ git, root, ref, definition, inspection, record }, fetching, stopped);
  }

  if (stopped()) {
    return inspection;
  }

  inspection.values = await readEnvironment(folder, inspection.environmentFiles, record);

  return inspection;
}
