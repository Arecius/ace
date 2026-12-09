import { basename, dirname, join } from '@std/path';
import { type OperationResult, Rejection, succeed } from '@/core/operation.ts';
import { createGit, type Git } from '@/git/lib/client.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { contextOf } from '@/stacks/tests/fakes.ts';

export const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

export const commit = 'abc123';

type Files = Record<string, { text: string; mode?: number }>;

// A project in a folder of its own under the test root, with this `deploy` section and these
// files; the folder is removed when `run` ends.
export async function withProject<T>(
  deploy: Record<string, unknown>,
  files: Files,
  run: (project: { root: string; context: ReturnType<typeof contextOf> }) => Promise<T>,
): Promise<T> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'deploys-' }));

  try {
    for (const [path, { text, mode = 0o755 }] of Object.entries(files)) {
      await Deno.mkdir(dirname(join(root, path)), { recursive: true });
      await Deno.writeTextFile(join(root, path), text, { mode });
    }

    const project = { root, directory: root } as ReturnType<typeof contextOf>['project'];

    return await run({ root, context: contextOf({ deploy }, { project, projectRoot: root }) });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

type Answer = OperationResult<unknown> | ((...args: string[]) => OperationResult<unknown>);

// What Git prints for a request whose arguments hold `argv`, in order (the `-C <path>` every call
// starts with left out). The first that matches answers.
export type GitReply = {
  argv: string[];
  outcome: Partial<ProcessOutcome> | ((argv: string[]) => Partial<ProcessOutcome>);
};

// The only method deploys still calls on the Git handle; everything else goes out as a Git command.
type Method = 'removeWorktree';

export type GitAnswers = Partial<Record<Method, Answer>> & { git?: GitReply[] };

// A Git over a clean checkout at `root` whose every ref means the published commit `commit`,
// version `v1`, with no tags anywhere. `answers` replaces what a method answers, and `answers.git`
// what a Git command prints. `calls` names each method called and each Git command run, by what
// the command reads (see `readOf`), and `requests` holds the exact argv of each Git command.
export function fakeGit(root: string, answers: GitAnswers = {}) {
  const calls: string[] = [];
  const requests: string[][] = [];

  const defaults: Record<Method, unknown> = {
    removeWorktree: undefined,
  };

  const runner: ProcessRunner = {
    run(request) {
      const argv = request.argv[0] === '-C' ? request.argv.slice(2) : request.argv;

      if (argv[0] !== '--version') {
        calls.push(readOf(argv));
        requests.push(request.argv);
      }

      const reply = (answers.git ?? []).find((rule) => holds(argv, rule.argv));
      let outcome = gitDefault(root, argv);

      if (reply) {
        outcome = typeof reply.outcome === 'function' ? reply.outcome(argv) : reply.outcome;
      }

      return Promise.resolve(processOutcome(outcome));
    },
  };

  const methods = Object.fromEntries(
    (Object.keys(defaults) as Method[]).map((method) => [
      method,
      // The answers are written as results; the fake gives what the real Git does with one: its
      // data, or the same failure as a rejection.
      // eslint-disable-next-line require-await -- a refusal must be a rejected promise
      async (...args: string[]) => {
        const answer = answers[method] ?? succeed(defaults[method]);

        calls.push(method);

        const result = typeof answer === 'function' ? answer(...args) : answer;

        if (!result.success) {
          throw new Rejection(result.errors, { details: result.details });
        }

        return result.data;
      },
    ]),
  );

  const git = { ...createGit({ runner, signal: new AbortController().signal }), ...methods } as Git;

  return { git, calls, requests };
}

// What the clean checkout prints: its top, no changes, `commit` for every revision, `v1` for
// `describe`, `origin` holding every commit, and at a commit a folder for a name with no dot and
// an executable file for one with a dot.
function gitDefault(root: string, argv: string[]): Partial<ProcessOutcome> {
  const [command] = argv;
  const last = argv.at(-1) ?? '';

  if (command === '--version') {
    return { stdout: 'git version 2.45.0\n' };
  }

  if (command === 'rev-parse' && argv.includes('--show-toplevel')) {
    return { stdout: `${root}\n` };
  }

  if (command === 'rev-parse') {
    return { stdout: `${commit}\n` };
  }

  if (command === 'ls-tree') {
    const listed = basename(last).includes('.') ? '100755 blob' : '040000 tree';

    return { stdout: `${listed} ${commit}\t${last}\n` };
  }

  if (command === 'remote' && argv[1] === 'get-url') {
    return { stdout: 'git@example.com:shop.git\n' };
  }

  if (command === 'show-ref') {
    return { exitCode: 1 };
  }

  if (command === 'for-each-ref' && argv.includes('--count=1')) {
    return { stdout: `${commit} commit\trefs/remotes/origin/main\n` };
  }

  if (command === 'rev-list') {
    return { stdout: '1\n' };
  }

  if (command === 'describe') {
    return { stdout: 'v1\n' };
  }

  return {};
}

// The name of what a Git command reads, as the tests call it; its subcommand for any other.
function readOf(argv: string[]): string {
  const [command] = argv;

  if (command === 'rev-parse') {
    return argv.includes('--show-toplevel') ? 'checkoutTop' : 'commitOf';
  }

  if (command === 'ls-tree') {
    return basename(argv.at(-1) ?? '').includes('.') ? 'fileMode' : 'folderExists';
  }

  if (command === 'worktree') {
    return argv[1] === 'add' ? 'detachedWorktree' : 'worktrees';
  }

  if (command === 'fetch') {
    return 'fetchOrigin';
  }

  if (command === 'ls-remote') {
    return argv.includes('refs/tags/deploy/*') ? 'deployTags' : 'originTags';
  }

  if (command === 'push') {
    return 'pushTag';
  }

  if (command === 'tag') {
    return 'createLocalTag';
  }

  if (command === 'update-ref') {
    return argv.includes('-d') ? 'dropPendingTag' : 'recordPendingTag';
  }

  return command;
}

// Whether `argv` holds every one of `wanted`, in that order.
function holds(argv: string[], wanted: string[]): boolean {
  let at = 0;

  for (const arg of argv) {
    if (arg === wanted[at]) {
      at += 1;
    }
  }

  return at === wanted.length;
}

function processOutcome(outcome: Partial<ProcessOutcome>): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...outcome,
  };
}

// A runner that starts nothing and answers every request with this outcome.
export function fakeRunner(outcome: Partial<ProcessOutcome> = {}) {
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      return Promise.resolve({
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout: '',
        stderr: '',
        truncated: false,
        ...outcome,
      });
    },
  };

  return { runner, requests };
}
