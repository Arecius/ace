import { join, relative, resolve } from '@std/path';
import {
  attempt,
  type Failure,
  MaxStderrLength,
  Rejection,
  type RejectionError,
  rejectionError,
  unwrap,
} from '@/core/operation.ts';
import { isDeployTag } from '@/deploys/tags.ts';
import { loadEnvironmentFiles } from '@/tasks/lib/environment.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ProcessRequest } from '@/infrastructure/process.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { scriptCommand } from '@/tasks/plan.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

// What `ace deploy` and `ace plan deploy` both establish, in the same order. `ace deploy` stops at
// the first failed check; the plan carries on and reports them all.

export type InspectInput = {
  context: ResolveOutput;
  environment: string;
  ref: string;
  forwarded: string[];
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

type Definition = Manifest['deploy'][string];

// `tag` is the tag's plain name, when the ref named a tag.
type ResolvedRef = { commit: string | null; error: string | null; tag?: string };

// Deno refuses to start a program with one of these under a scoped --allow-run, in any case and
// with white space around the name, unless its value is blank.
const loaderVariable = /^\p{White_Space}*(LD_|DYLD_)/iu;
const notBlank = /\P{White_Space}/u;

const refused = (error: string): ResolvedRef => ({ commit: null, error });

const unconfirmedTag =
  'only a local tag reaches it, and that cannot be confirmed without the network; ace deploy will confirm it against origin';

// The shell replaces itself with the target, which keeps the script's own shebang. The run grants
// are compiled in, so a project's script could never be listed in them.
export function shellStart([target, ...rest]: string[]): string[] {
  return ['-c', 'exec "$0" "$@"', target, ...rest];
}

// What a script of the checkout has to pass before it is started.
export async function scriptProblem(path: string): Promise<'missing' | 'not_executable' | null> {
  try {
    const { isFile, mode } = await Deno.stat(path);

    if (!isFile) {
      return 'missing';
    }

    // Any of the three execute bits, as a digit of the mode in octal.
    return /[1357]/.test((mode ?? 0).toString(8).slice(-3)) ? null : 'not_executable';
  } catch {
    return 'missing';
  }
}

// A program started from the primary checkout as it is now, in a group of its own: a status script
// or an ops task. There is no worktree and no clean-tree check.
export function checkoutRun({
  context,
  environment,
  folder,
  command,
  values,
  variables = {},
  stdin,
  timeoutMs,
  signal,
  start = shellStart,
}: {
  context: ResolveOutput;
  environment: string;
  folder: string;
  command: string[];
  // From the environment files, and never shown.
  values: Record<string, string>;
  variables?: Record<string, string>;
  stdin: ProcessRequest['stdin'];
  timeoutMs: number;
  signal: AbortSignal;
  start?: (target: string[]) => string[];
}): ProcessRequest {
  return {
    executable: '/bin/sh',
    argv: start(command),
    cwd: folder,
    env: {
      ...Deno.env.toObject(),
      ...values,
      ACE_DEPLOY_ENV: environment,
      ACE_PROJECT_ROOT: context.projectRoot,
      ...variables,
    },
    stdin,
    output: 'stream',
    timeoutMs,
    signal,
    group: true,
  };
}

export function sourceFolder(
  { manifest, project }: ResolveOutput,
  definition?: Definition,
): string {
  return definition?.repository
    ? resolve(project.root, manifest.repositories[definition.repository].path)
    : project.directory;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

// A refusal that carries words of its own, cut where a tool's are.
function refusalWith(error: string, words: string): Rejection {
  return new Rejection([error], {
    details: {
      stderr: words.slice(0, MaxStderrLength),
      exitCode: null,
      truncated: words.length > MaxStderrLength,
    },
  });
}

// A branch means what origin has: a local branch that differs from it, or that origin does not
// have, is refused, so a stale or unpushed branch never deploys.
async function resolveBranch(
  git: Git,
  root: string,
  branch: string,
  local: boolean,
): Promise<ResolvedRef> {
  const published = await git.commitOf(root, `refs/remotes/origin/${branch}`);
  const held = local ? await git.commitOf(root, `refs/heads/${branch}`) : published;

  return { commit: published, error: held === published ? null : 'deploy_branch_differs' };
}

async function resolveCommit(git: Git, root: string, revision: string): Promise<ResolvedRef> {
  const commit = await git.commitOf(root, revision);

  return { commit, error: commit ? null : 'deploy_ref_unresolved' };
}

// The commit a ref means. A name that is both a tag and a branch is refused, because either guess
// could deploy the wrong thing; `refs/tags/<name>` and `origin/<name>` say which one. What the
// ref itself refuses is the `error` of the answer; a Git that cannot say is a rejection.
export async function resolveRef({
  git,
  root,
  ref,
}: {
  git: Git;
  root: string;
  ref: string;
}): Promise<ResolvedRef> {
  if (!ref || ref.startsWith('-') || ref.includes('\0')) {
    return refused('deploy_ref_invalid');
  }

  // Revision syntax such as `HEAD~1` is no name: like a sha, it means a commit.
  if (!(await git.refFormatValid(root, ref))) {
    return resolveCommit(git, root, ref);
  }

  const branch = ref.replace(/^(refs\/)?heads\//, '');
  const tagName = ref.replace(/^(refs\/)?tags\//, '');
  const tag = await git.refExists(root, `refs/tags/${tagName}`);
  const local = await git.refExists(root, `refs/heads/${branch}`);
  const remote = await git.branchOnOrigin(root, branch);

  if (tag && (local || remote)) {
    return refused('deploy_ref_ambiguous');
  }

  if (remote) {
    return resolveBranch(git, root, branch, local);
  }

  if (local) {
    return refused('deploy_commit_unpublished');
  }

  const resolved = await resolveCommit(git, root, ref);

  return tag ? { ...resolved, tag: tagName } : resolved;
}

export function commandOf(
  definition: { argv?: string[]; script?: string },
  forwarded: string[],
): string[] {
  const command =
    definition.script === undefined
      ? (definition.argv as string[])
      : [scriptCommand(definition.script)];

  return [...command, ...forwarded];
}

const fileRefusals: Record<string, string> = {
  environment_file_missing: 'deploy_environment_file_missing',
  dotenv_malformed: 'deploy_environment_file_malformed',
};

// Adds a file's variables to `values`. The identifier of what refused the file, or null.
async function addFile(values: Record<string, string>, path: string): Promise<string | null> {
  try {
    Object.assign(values, ...(await loadEnvironmentFiles([path])));

    return null;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return fileRefusals[error.errors[0].id] ?? 'deploy_environment_file_unreadable';
  }
}

// The environment files in order, then whether those variables and the host's can be passed on. A
// failure names the file or the variable, never a value, and no parser message is carried over.
export async function readEnvironment(
  folder: string,
  files: string[],
  record: (name: string, error: RejectionError | null) => void,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};

  for (const file of files) {
    const error = await addFile(values, resolve(folder, file));

    record(`environment file ${file}`, error ? { id: error, file } : null);
  }

  const variables = Object.entries({ ...Deno.env.toObject(), ...values });

  const blocked = variables.find(
    ([key, value]) => loaderVariable.test(key) && notBlank.test(value),
  );

  const unusable = variables.find(([, value]) => value.includes('\0'));

  record(
    'variables can be passed on',
    blocked ? { id: 'deploy_environment_refused', variable: blocked[0] } : null,
  );

  record(
    'values can be passed on',
    unusable ? { id: 'deploy_environment_value_refused', variable: unusable[0] } : null,
  );

  return values;
}

// The top of the checkout a deploy works on, or null when there is none. A declared repository is
// a checkout of its own, so a folder that only sits inside another one is no repository, even
// though Git would answer for it.
export async function checkoutOf(
  git: Git,
  folder: string,
  declared: boolean,
): Promise<string | null> {
  if (!(await exists(folder))) {
    return null;
  }

  const top = await git.checkoutTop(folder);

  if (!declared || top === null) {
    return top;
  }

  return top === (await Deno.realPath(folder)) ? top : null;
}

type Recorder = (name: string, error: string | RejectionError | null, refusal?: Rejection) => void;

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

// A failure to read origin under the caller's identifier. Git says nothing at a deadline, so the
// rejection says what happened in its place.
export function originRejection(failure: Failure, error: string): Rejection {
  return failure.errors[0].id === 'operation_timeout'
    ? refusalWith(error, 'Origin did not answer within the deadline.')
    : new Rejection([error], { details: failure.details });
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

// Runs the checks and gives what they found: each check with its identifier, and the first one
// that failed as `refusal`. It rejects only when Git cannot answer, with Git's own identifier.
export async function inspect({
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
