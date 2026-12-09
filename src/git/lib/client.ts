import { reject, Rejection, rejectTool } from '@/core/operation.ts';
import { dirname, isAbsolute, normalize } from '@std/path';
import { gitTooOld, minimumGitVersion, parseGitVersion } from '@/core/gitVersion.ts';
import {
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';

import { rejectWithOutput } from '@/infrastructure/rejection.ts';
import { cleanupMounts } from '@/infrastructure/rootCleanup.ts';

export type GitRepository = {
  primaryPath: string;
  workspacePath: string;
  branch: string;
  baseCommit: string;
  // The branch of this name that was already there; null when it was made from the base ref.
  existing: 'branch' | 'origin_branch' | null;
};

type GitDependencies = {
  runner: ProcessRunner;
  signal: AbortSignal;
};

// A fetch or a full checkout can take far longer than a look at the repository.
const slowGitTimeoutMs = 600000;

// A push of a deploy tag or a read of them must not hold the command up for long, but an SSH agent
// may wait for the user to approve the key first.
export const tagTimeoutMs = 120000;

// A refusal by git itself takes the caller's identifier and keeps git's own message; anything else
// (a permission refusal, a spawn failure) keeps its own identifier.
function refine(rejection: Rejection, error: string): Rejection {
  return rejection.errors[0].id === 'git_failed'
    ? new Rejection([error], { fields: rejection.fields, details: rejection.details })
    : rejection;
}

async function refined<T>(error: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (thrown) {
    throw thrown instanceof Rejection ? refine(thrown, error) : thrown;
  }
}

async function missingOrEmpty(path: string): Promise<boolean> {
  try {
    return (await Array.fromAsync(Deno.readDir(path))).length === 0;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return true;
    }

    throw error;
  }
}

// Each tag with the commit it holds. An annotated tag is listed twice, the peeled `^{}` line right
// after its own, so the commit is what stays.
function parseRemoteTags(listing: string): Map<string, string> {
  const lines = listing.split('\n').filter(Boolean);

  return new Map(lines.map(parseRemoteTag));
}

function parseRemoteTag(line: string): [string, string] {
  const [commit, name] = line.split('\t');

  return [name.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, ''), commit];
}

// Nobody is there to answer a prompt, and a deadline must not be spent waiting for one.
function withoutPrompts() {
  return { ...hostEnvironment(), GIT_TERMINAL_PROMPT: '0' };
}

export type Git = ReturnType<typeof createGit>;

export function createGit(deps: GitDependencies) {
  return {
    // For an operation that changes something before it first uses a repository.
    requireSupported: (path: string) => requireSupportedGit(deps, path),
    worktree: (...args: Tail<Parameters<typeof worktree>>) => worktree(deps, ...args),
    clone: (...args: Tail<Parameters<typeof clone>>) => clone(deps, ...args),
    worktrees: (...args: Tail<Parameters<typeof worktrees>>) => worktrees(deps, ...args),
    removeWorktree: (...args: Tail<Parameters<typeof removeWorktree>>) =>
      removeWorktree(deps, ...args),
    repairWorktree: (...args: Tail<Parameters<typeof repairWorktree>>) =>
      repairWorktree(deps, ...args),
    status: (...args: Tail<Parameters<typeof status>>) => status(deps, ...args),
    currentBranch: (...args: Tail<Parameters<typeof currentBranch>>) =>
      currentBranch(deps, ...args),
    unpublishedCommits: (...args: Tail<Parameters<typeof unpublishedCommits>>) =>
      unpublishedCommits(deps, ...args),
    checkoutTop: (...args: Tail<Parameters<typeof checkoutTop>>) => checkoutTop(deps, ...args),
    unignoredFiles: (...args: Tail<Parameters<typeof unignoredFiles>>) =>
      unignoredFiles(deps, ...args),
    fetchOrigin: (...args: Tail<Parameters<typeof fetchOrigin>>) => fetchOrigin(deps, ...args),
    originTags: (...args: Tail<Parameters<typeof originTags>>) => originTags(deps, ...args),
    originUrl: (...args: Tail<Parameters<typeof originUrl>>) => originUrl(deps, ...args),
    deployTags: (...args: Tail<Parameters<typeof deployTags>>) => deployTags(deps, ...args),
    pushTag: (...args: Tail<Parameters<typeof pushTag>>) => pushTag(deps, ...args),
    recordPendingTag: (...args: Tail<Parameters<typeof recordPendingTag>>) =>
      recordPendingTag(deps, ...args),
    pendingTags: (...args: Tail<Parameters<typeof pendingTags>>) => pendingTags(deps, ...args),
    createLocalTag: (...args: Tail<Parameters<typeof createLocalTag>>) =>
      createLocalTag(deps, ...args),
    localDeployTags: (...args: Tail<Parameters<typeof localDeployTags>>) =>
      localDeployTags(deps, ...args),
    dropPendingTag: (...args: Tail<Parameters<typeof dropPendingTag>>) =>
      dropPendingTag(deps, ...args),
    refFormatValid: (...args: Tail<Parameters<typeof refFormatValid>>) =>
      refFormatValid(deps, ...args),
    refExists: (...args: Tail<Parameters<typeof refExists>>) => refExists(deps, ...args),
    branchOnOrigin: (...args: Tail<Parameters<typeof branchOnOrigin>>) =>
      branchOnOrigin(deps, ...args),
    commitOf: (...args: Tail<Parameters<typeof commitOf>>) => commitOf(deps, ...args),
    buildFiles: (...args: Tail<Parameters<typeof buildFiles>>) => buildFiles(deps, ...args),
    filesNamed: (...args: Tail<Parameters<typeof filesNamed>>) => filesNamed(deps, ...args),
    onOrigin: (...args: Tail<Parameters<typeof onOrigin>>) => onOrigin(deps, ...args),
    localTagsHolding: (...args: Tail<Parameters<typeof localTagsHolding>>) =>
      localTagsHolding(deps, ...args),
    reachableFrom: (...args: Tail<Parameters<typeof reachableFrom>>) =>
      reachableFrom(deps, ...args),
    describe: (...args: Tail<Parameters<typeof describe>>) => describe(deps, ...args),
    fileMode: (...args: Tail<Parameters<typeof fileMode>>) => fileMode(deps, ...args),
    folderExists: (...args: Tail<Parameters<typeof folderExists>>) => folderExists(deps, ...args),
    detachedWorktree: (...args: Tail<Parameters<typeof detachedWorktree>>) =>
      detachedWorktree(deps, ...args),
  };
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;

const pendingPrefix = 'refs/ace/pending/';

// The installed version as read, once for each runner; null when it could not be read.
const installedVersions = new WeakMap<ProcessRunner, string | null>();

// Refuses a Git older than Ace works with. One whose version cannot be read is let through.
async function requireSupportedGit(deps: GitDependencies, cwd: string): Promise<void> {
  if (!installedVersions.has(deps.runner)) {
    const asked = await launchGit(deps, cwd, ['--version']);
    const read = processSucceeded(asked) ? parseGitVersion(asked.stdout) : null;

    installedVersions.set(deps.runner, read);
  }

  const installed = installedVersions.get(deps.runner);

  if (installed && gitTooOld(installed)) {
    reject({ id: 'git_too_old', installed, minimum: minimumGitVersion });
  }
}

// Every use of a repository goes through here or `checkoutTop`, so this is where Git is checked.
async function runGit(
  deps: GitDependencies,
  cwd: string,
  ...rest: [argv: string[], timeoutMs?: number, group?: boolean, env?: Record<string, string>]
): Promise<ProcessOutcome> {
  await requireSupportedGit(deps, cwd);

  return launchGit(deps, cwd, ...rest);
}

async function launchGit(
  deps: GitDependencies,
  cwd: string,
  argv: string[],
  timeoutMs = 30000,
  group = false,
  env = hostEnvironment(),
): Promise<ProcessOutcome> {
  const { runner, signal } = deps;

  const outcome = await runner.run({
    executable: 'git',
    argv,
    cwd,
    env,
    stdin: 'closed',
    output: 'capture',
    timeoutMs,
    signal,
    group,
  });

  if (outcome.cancelled) {
    reject('operation_cancelled');
  }

  if (outcome.timedOut) {
    reject('operation_timeout');
  }

  return outcome;
}

async function execute(
  deps: GitDependencies,
  cwd: string,
  argv: string[],
  timeoutMs?: number,
  group?: boolean,
  env?: Record<string, string>,
): Promise<string> {
  const outcome = await runGit(deps, cwd, argv, timeoutMs, group, env);

  return processSucceeded(outcome)
    ? outcome.stdout.trim()
    : rejectTool('git', 'git_failed', outcome);
}

async function probe(deps: GitDependencies, cwd: string, argv: string[]): Promise<string | null> {
  const outcome = await runGit(deps, cwd, [...argv.slice(0, -1), '--quiet', ...argv.slice(-1)]);

  if (processSucceeded(outcome)) {
    return outcome.stdout.trim();
  }

  return outcome.exitCode === 1 && !outcome.signal
    ? null
    : rejectTool('git', 'git_failed', outcome);
}

async function worktree(
  deps: GitDependencies,
  input: {
    primaryPath: string;
    workspacePath: string;
    branch: string;
    baseRef: string;
  },
): Promise<GitRepository> {
  const { primaryPath, workspacePath, branch, baseRef } = input;

  if (
    !branch ||
    branch.startsWith('-') ||
    branch.includes('\0') ||
    baseRef.startsWith('-') ||
    baseRef.includes('\0')
  ) {
    reject('branch_invalid');
  }

  await refined(
    'branch_invalid',
    execute.bind(null, deps, primaryPath, ['check-ref-format', '--branch', branch]),
  );

  const topLevel = await execute(deps, primaryPath, [
    '-C',
    primaryPath,
    'rev-parse',
    '--show-toplevel',
  ]);

  if (topLevel !== primaryPath) {
    reject('source_missing');
  }

  const localBranch = await probe(deps, primaryPath, [
    '-C',
    primaryPath,
    'show-ref',
    '--verify',
    `refs/heads/${branch}`,
  ]);

  const remoteBranch = await probe(deps, primaryPath, [
    '-C',
    primaryPath,
    'show-ref',
    '--verify',
    `refs/remotes/origin/${branch}`,
  ]);

  const localExists = localBranch !== null;
  const remoteExists = remoteBranch !== null;
  let selectedBase = baseRef;

  if (!localExists && !remoteExists && !selectedBase) {
    const remoteHead = await probe(deps, primaryPath, [
      '-C',
      primaryPath,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
    ]);

    if (remoteHead === null) {
      reject('base_ref_unresolved');
    }

    selectedBase = remoteHead;
  }

  let baseTarget = selectedBase;
  let existing: GitRepository['existing'] = null;

  // The full ref names: a tag of the same name would win over the short one.
  if (localExists) {
    baseTarget = `refs/heads/${branch}`;
    existing = 'branch';
  } else if (remoteExists) {
    baseTarget = `refs/remotes/origin/${branch}`;
    existing = 'origin_branch';
  }

  const base = await refined(
    'base_ref_unresolved',
    execute.bind(null, deps, primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--verify',
      `${baseTarget}^{commit}`,
    ]),
  );

  // A folder deleted by hand leaves its worktree registered, which makes Git refuse the path;
  // pruning only forgets worktrees whose folder is gone.
  if (await missingOrEmpty(workspacePath)) {
    await execute(deps, primaryPath, ['-C', primaryPath, 'worktree', 'prune']);
  }

  let args = ['-C', primaryPath, 'worktree', 'add', '-b', branch, workspacePath, base];

  if (localExists) {
    args = ['-C', primaryPath, 'worktree', 'add', workspacePath, branch];
  } else if (remoteExists) {
    args = [
      '-C',
      primaryPath,
      'worktree',
      'add',
      '--track',
      '-b',
      branch,
      workspacePath,
      `origin/${branch}`,
    ];
  }

  try {
    await execute(deps, primaryPath, args);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    const stderr = error.details?.stderr ?? '';

    if (/already exists/i.test(stderr)) {
      throw refine(error, 'workspace_path_exists');
    }

    // Only a branch that is checked out in another worktree is `branch_in_use`; any other
    // refusal stays Git's own `git_failed` with its message.
    throw /already (checked out|used by worktree)/i.test(stderr)
      ? refine(error, 'branch_in_use')
      : error;
  }

  return {
    primaryPath,
    workspacePath,
    branch,
    baseCommit: base,
    existing,
  };
}

// The folders of every worktree registered to a repository, its own checkout included.
async function worktrees(deps: GitDependencies, primaryPath: string): Promise<string[]> {
  const listed = await runGit(deps, primaryPath, [
    '-C',
    primaryPath,
    'worktree',
    'list',
    '--porcelain',
    '-z',
  ]);

  if (!processSucceeded(listed)) {
    rejectTool('git', 'git_failed', listed);
  }

  return listed.stdout
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}

// Rewrites Git's two links between a repository and a worktree after either one moved.
async function repairWorktree(
  deps: GitDependencies,
  repository: string,
  path: string,
): Promise<void> {
  await execute(deps, repository, ['-C', repository, 'worktree', 'repair', path]);
}

async function clone(
  deps: GitDependencies,
  input: {
    remote: string;
    destination: string;
  },
): Promise<void> {
  const { remote, destination } = input;

  if (!remote || remote.includes('\0')) {
    reject('source_missing');
  }

  await refined(
    'source_missing',
    execute.bind(null, deps, dirname(destination), ['clone', '--', remote, destination]),
  );
}

// Git refuses a worktree with modified or untracked files unless force is passed explicitly, and
// a locked one unless it is passed twice.
async function removeWorktree(
  deps: GitDependencies,
  repository: string,
  path: string,
  { force = false, locked = false }: { force?: boolean; locked?: boolean } = {},
): Promise<void> {
  if (!isAbsolute(repository) || !isAbsolute(path)) {
    reject('repository_path_invalid');
  }

  const mounts = await cleanupMounts(path);

  if (mounts.length) {
    rejectWithOutput('permission_denied', { stderr: mounts.join('\n'), exitCode: null });
  }

  try {
    await execute(deps, repository, [
      '-C',
      repository,
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      ...(locked ? ['--force'] : []),
      path,
    ]);
  } catch (refusal) {
    if (!(refusal instanceof Rejection)) {
      throw refusal;
    }

    // Git can delete its registration before failing to unlink root-written contents.
    // After the caller cleared that exact folder, an absent and unregistered worktree is
    // already removed. Never prune other runs' registrations to repair this one.
    const absent = await Deno.lstat(path).then(
      () => false,
      (error) => error instanceof Deno.errors.NotFound,
    );

    if (absent && (await unregistered(deps, repository, path))) {
      return;
    }

    throw refusal;
  }
}

// Whether the repository could be read and no longer lists this worktree.
async function unregistered(
  deps: GitDependencies,
  repository: string,
  path: string,
): Promise<boolean> {
  try {
    return !(await worktrees(deps, repository)).includes(path);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return false;
  }
}

// Uncommitted or untracked changes in a checkout, one `XY path` entry each (git's short status
// format), except untracked files whose path is exactly one of `ignore` (relative to the
// checkout, such as copied env files). The output is read raw and NUL-separated: a trimmed
// listing loses the leading space of ` M path`, and `--porcelain` text quotes odd paths.
async function status(
  deps: GitDependencies,
  path: string,
  { ignore = [] }: { ignore?: string[] } = {},
): Promise<string[]> {
  const listed = await runGit(deps, path, [
    '-C',
    path,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);

  if (!processSucceeded(listed)) {
    rejectTool('git', 'git_failed', listed);
  }

  const tokens = listed.stdout.split('\0').filter(Boolean);
  const entries: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];

    entries.push(entry);

    // A rename or copy is followed by the path it came from, which has no status of its own.
    if (/[RC]/.test(entry.slice(0, 2))) {
      index += 1;
    }
  }

  const copies = ignore.map((file) => normalize(file));

  return entries.filter((entry) => !(entry.startsWith('?? ') && copies.includes(entry.slice(3))));
}

// The branch a checkout is on; empty when HEAD is detached.
function currentBranch(deps: GitDependencies, path: string): Promise<string> {
  return execute(deps, path, ['-C', path, 'branch', '--show-current']);
}

// Commits of the checked-out branch that no other branch, local or remote, contains.
async function unpublishedCommits(deps: GitDependencies, path: string): Promise<number> {
  const branch = await execute(deps, path, ['-C', path, 'branch', '--show-current']);

  const counted = await execute(deps, path, [
    '-C',
    path,
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    ...(branch ? [`--exclude=${branch}`] : []),
    '--branches',
    '--remotes',
  ]);

  return Number(counted);
}

// The top of the checkout holding a folder; null when the folder is in no Git repository.
async function checkoutTop(deps: GitDependencies, path: string): Promise<string | null> {
  // Asking whether there is a repository needs no particular Git; using the one found does.
  const listed = await launchGit(deps, path, ['-C', path, 'rev-parse', '--show-toplevel']);

  if (!processSucceeded(listed)) {
    return null;
  }

  await requireSupportedGit(deps, path);

  return listed.stdout.trim();
}

// Those of the files, relative to the checkout, that Git neither tracks nor ignores.
async function unignoredFiles(
  deps: GitDependencies,
  path: string,
  files: string[],
): Promise<string[]> {
  if (!files.length) {
    return [];
  }

  const listed = await execute(deps, path, [
    '-C',
    path,
    '--literal-pathspecs',
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
    '--',
    ...files,
  ]);

  return splitEntries(listed);
}

// Pruning drops the tracking refs of branches origin deleted, so they stop counting as published.
function fetchOrigin(deps: GitDependencies, path: string): Promise<string> {
  return execute(deps, path, ['-C', path, 'fetch', '--prune', 'origin'], slowGitTimeoutMs);
}

// Where `origin` points, as the checkout has it.
function originUrl(deps: GitDependencies, path: string): Promise<string> {
  return execute(deps, path, ['-C', path, 'remote', 'get-url', 'origin']);
}

// Each tag of `origin` with the commit it holds.
async function originTags(deps: GitDependencies, path: string): Promise<Map<string, string>> {
  const listed = await execute(
    deps,
    path,
    ['-C', path, 'ls-remote', '--tags', 'origin'],
    slowGitTimeoutMs,
  );

  return parseRemoteTags(listed);
}

// The deploy tags `origin` holds, read from origin itself. In its own group, as `pushTag` is, so
// SSH has no terminal to prompt on.
async function deployTags(deps: GitDependencies, path: string): Promise<Map<string, string>> {
  const listed = await execute(
    deps,
    path,
    ['-C', path, 'ls-remote', '--tags', 'origin', 'refs/tags/deploy/*'],
    tagTimeoutMs,
    true,
    withoutPrompts(),
  );

  return parseRemoteTags(listed);
}

async function recordPendingTag(
  deps: GitDependencies,
  path: string,
  tag: string,
  commit: string,
): Promise<void> {
  await execute(deps, path, ['-C', path, 'update-ref', `${pendingPrefix}${tag}`, commit]);
}

async function pendingTags(deps: GitDependencies, path: string): Promise<Map<string, string>> {
  const listed = await execute(deps, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    `${pendingPrefix}deploy/`,
  ]);

  const pending = new Map<string, string>();

  for (const line of listed.split('\n').filter(Boolean)) {
    const [ref, commit] = line.split(' ');

    pending.set(ref.slice(pendingPrefix.length), commit);
  }

  return pending;
}

// `tags: local`: the outcome tag is made here and never pushed. `git tag` refuses a name that
// exists, so nothing is moved.
async function createLocalTag(
  deps: GitDependencies,
  path: string,
  tag: string,
  commit: string,
): Promise<void> {
  await execute(deps, path, ['-C', path, 'tag', tag, commit]);
}

// This checkout's own deploy tags, with the commit each names.
async function localDeployTags(deps: GitDependencies, path: string): Promise<Map<string, string>> {
  const listed = await execute(deps, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname:strip=2) %(objectname) %(*objectname)',
    'refs/tags/deploy/',
  ]);

  const tags = new Map<string, string>();

  for (const line of listed.split('\n').filter(Boolean)) {
    const [tag, object, peeled] = line.split(' ');

    tags.set(tag, peeled || object);
  }

  return tags;
}

async function dropPendingTag(deps: GitDependencies, path: string, tag: string): Promise<void> {
  await execute(deps, path, ['-C', path, 'update-ref', '-d', `${pendingPrefix}${tag}`]);
}

// Git's own status lines for this tag in `push --porcelain`: `To <url>`, then flag, tab,
// `<from>:<to>`, tab, summary. A pre-push hook writes to the same stdout before Git does and can
// print anything, so only what follows the last `To` line counts.
function tagStatusLines(stdout: string, tag: string): string[] {
  const lines = stdout.split('\n');
  const start = lines.findLastIndex((line) => line.startsWith('To '));

  if (start === -1) {
    return [];
  }

  return lines.slice(start + 1).filter((line) => matchesTagStatus(line, tag));
}

function matchesTagStatus(line: string, tag: string): boolean {
  const fields = line.split('\t');

  return fields.length === 3 && fields[0].length === 1 && fields[1].endsWith(`:refs/tags/${tag}`);
}

// The one thing Ace pushes. The refspec makes no local tag and nothing forces it. Git refuses a
// tag that exists at another commit, but calls one at this commit up to date and exits 0, which
// only the porcelain `=` line tells apart from a push; that form also puts the refusal on stdout.
// The two other options keep `push.followTags` and `push.recurseSubmodules` from adding to it.
// In its own group, so a Ctrl-C at the terminal stays with Ace, which decides.
async function pushTag(
  deps: GitDependencies,
  path: string,
  commit: string,
  tag: string,
): Promise<void> {
  const pushed = await runGit(
    deps,
    path,
    [
      '-C',
      path,
      'push',
      '--porcelain',
      '--no-follow-tags',
      '--recurse-submodules=no',
      'origin',
      `${commit}:refs/tags/${tag}`,
    ],
    tagTimeoutMs,
    true,
    withoutPrompts(),
  );

  const lines = tagStatusLines(pushed.stdout, tag);

  if (!processSucceeded(pushed)) {
    const refusals = lines.filter((line) => line.startsWith('!\t'));
    const stderr = [...refusals, pushed.stderr].join('\n');

    rejectTool('git', 'git_failed', { ...pushed, stderr });
  }

  if (lines.some((line) => line.startsWith('=\t'))) {
    rejectWithOutput(
      'git_failed',
      {
        stderr: `origin already has ${tag} at this commit, so nothing was pushed.`,
        exitCode: 0,
      },
      'git',
    );
  }
}

async function refFormatValid(deps: GitDependencies, path: string, ref: string): Promise<boolean> {
  const checked = await runGit(deps, path, [
    '-C',
    path,
    'check-ref-format',
    '--allow-onelevel',
    ref,
  ]);

  return processSucceeded(checked);
}

async function refExists(deps: GitDependencies, path: string, ref: string): Promise<boolean> {
  const found = await probe(deps, path, ['-C', path, 'show-ref', '--verify', ref]);

  return found !== null;
}

// The full sha a revision names; null when it names no commit.
async function commitOf(
  deps: GitDependencies,
  path: string,
  revision: string,
): Promise<string | null> {
  const checked = await runGit(deps, path, [
    '-C',
    path,
    'rev-parse',
    '--verify',
    '--quiet',
    `${revision}^{commit}`,
  ]);

  return processSucceeded(checked) ? checked.stdout.trim() : null;
}

// The files Git sees under a folder, for an image build's inputs: each tracked file with the blob
// its index holds, and the paths that differ from it in the working tree (changed, deleted or
// untracked and not ignored). Null when the folder is not in a Git repository.
async function buildFiles(
  deps: GitDependencies,
  path: string,
): Promise<{ tracked: string[]; changed: string[] } | null> {
  const tracked = await runGit(deps, path, ['-C', path, 'ls-files', '-z', '--stage', '--', '.']);

  if (!processSucceeded(tracked)) {
    return null;
  }

  const changed = await runGit(deps, path, [
    '-C',
    path,
    'ls-files',
    '-z',
    '--modified',
    '--deleted',
    '--others',
    '--exclude-standard',
    '--',
    '.',
  ]);

  if (!processSucceeded(changed)) {
    return null;
  }

  return {
    tracked: splitEntries(tracked.stdout),
    changed: [...new Set(splitEntries(changed.stdout))],
  };
}

// The files of a checkout with this name, at any depth, that Git tracks or would add, as paths from
// the checkout. One listing; null when the folder is not in a Git repository.
async function filesNamed(
  deps: GitDependencies,
  path: string,
  name: string,
): Promise<string[] | null> {
  const listed = await runGit(deps, path, [
    '-C',
    path,
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    `:(glob)**/${name}`,
  ]);

  return processSucceeded(listed) ? [...new Set(splitEntries(listed.stdout))] : null;
}

// Whether `origin` has this branch as of the last fetch. The symbolic origin/HEAD only points at
// one, and a name that merely starts with this one is another branch.
async function branchOnOrigin(
  deps: GitDependencies,
  path: string,
  branch: string,
): Promise<boolean> {
  const name = `refs/remotes/origin/${branch}`;

  const listed = await execute(deps, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname) %(symref)',
    name,
  ]);

  return listed.split('\n').some((line) => line.trim() === name);
}

async function containedBy(
  deps: GitDependencies,
  path: string,
  commit: string,
  prefix: string,
): Promise<boolean> {
  const listed = await execute(deps, path, [
    '-C',
    path,
    'for-each-ref',
    '--count=1',
    `--contains=${commit}`,
    prefix,
  ]);

  return listed !== '';
}

// Whether a branch of `origin` contains the commit, as of the last fetch.
function onOrigin(deps: GitDependencies, path: string, commit: string): Promise<boolean> {
  return containedBy(deps, path, commit, 'refs/remotes/origin/');
}

// The plain names of the local tags whose history holds the commit.
async function localTagsHolding(
  deps: GitDependencies,
  path: string,
  commit: string,
): Promise<string[]> {
  const listed = await execute(deps, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname:strip=2)',
    `--contains=${commit}`,
    'refs/tags/',
  ]);

  return listed.split('\n').filter(Boolean);
}

// Whether one of these commits has this one in its history. A tag of origin that was never
// fetched has no local objects, and is skipped rather than an error.
async function reachableFrom(
  deps: GitDependencies,
  path: string,
  commit: string,
  commits: string[],
): Promise<boolean> {
  const counted = await execute(deps, path, [
    '-C',
    path,
    'rev-list',
    '--count',
    '--ignore-missing',
    commit,
    '--not',
    ...new Set(commits),
  ]);

  return counted === '0';
}

function describe(deps: GitDependencies, path: string, commit: string): Promise<string> {
  return execute(deps, path, [
    '-C',
    path,
    'describe',
    '--tags',
    '--always',
    '--exclude',
    'deploy/*',
    commit,
  ]);
}

// The mode of a file at a commit (`100755`), or null when the commit has no such file.
async function fileMode(
  deps: GitDependencies,
  path: string,
  commit: string,
  file: string,
): Promise<string | null> {
  const listed = await execute(deps, path, ['-C', path, 'ls-tree', commit, '--', file]);

  const [mode, type] = listed.split(/\s+/);

  return type === 'blob' ? mode : null;
}

// Whether a commit has a folder, or a link standing for one.
async function folderExists(
  deps: GitDependencies,
  path: string,
  commit: string,
  folder: string,
): Promise<boolean> {
  const listed = await execute(deps, path, ['-C', path, 'ls-tree', commit, '--', folder]);

  const [mode, type] = listed.split(/\s+/);

  return type === 'tree' || mode === '120000';
}

// `worktree add` checks out in a child process, which would outlive it and go on writing the
// folder; its own process group ends them together.
async function detachedWorktree(
  deps: GitDependencies,
  primaryPath: string,
  path: string,
  commit: string,
): Promise<void> {
  await execute(
    deps,
    primaryPath,
    ['-C', primaryPath, 'worktree', 'add', '--detach', path, commit],
    slowGitTimeoutMs,
    true,
  );
}

function splitEntries(output: string): string[] {
  return output.split('\0').filter(Boolean);
}
