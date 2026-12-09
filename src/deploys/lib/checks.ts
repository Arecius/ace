import { resolve } from '@std/path';
import { MaxStderrLength, Rejection, type RejectionError } from '@/core/operation.ts';
import { loadEnvironmentFiles } from '@/tasks/queries/environmentFiles.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ProcessRequest } from '@/infrastructure/process.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { scriptCommand } from '@/tasks/lib/plan.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

export type Definition = Manifest['deploy'][string];

// `tag` is the tag's plain name, when the ref named a tag.
type ResolvedRef = { commit: string | null; error: string | null; tag?: string };

// Deno refuses to start a program with one of these under a scoped --allow-run, in any case and
// with white space around the name, unless its value is blank.
const loaderVariable = /^\p{White_Space}*(LD_|DYLD_)/iu;
const notBlank = /\P{White_Space}/u;

function refused(error: string): ResolvedRef {
  return { commit: null, error };
}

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
export function checkoutRun(input: {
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
  const {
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
  } = input;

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
export function refusalWith(error: string, words: string): Rejection {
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
export async function resolveRef(input: {
  git: Git;
  root: string;
  ref: string;
}): Promise<ResolvedRef> {
  const { git, root, ref } = input;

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

  const blocked = variables.find(isBlockedVariable);

  const unusable = variables.find(containsNull);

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

// A failure to read origin under the caller's identifier. Git says nothing at a deadline, so the
// rejection says what happened in its place.
export function originRejection(refusal: Rejection, error: string): Rejection {
  return refusal.errors[0].id === 'operation_timeout'
    ? refusalWith(error, 'Origin did not answer within the deadline.')
    : new Rejection([error], { details: refusal.details });
}

// What a check records: its name and what it found; the refusal says more than the identifier.
export type Recorder = (
  name: string,
  error: string | RejectionError | null,
  refusal?: Rejection,
) => void;

function containsNull([, value]: [string, string]): boolean {
  return value.includes('\0');
}

function isBlockedVariable([key, value]: [string, string]): boolean {
  return loaderVariable.test(key) && notBlank.test(value);
}
