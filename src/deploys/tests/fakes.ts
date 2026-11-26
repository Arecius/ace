import { dirname, join } from '@std/path';
import { type OperationResult, Rejection, succeed } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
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

// A Git over a clean checkout at `root` whose every ref means the published commit `commit`,
// version `v1`, with no tags anywhere. `answers` replaces what a method answers.
export function fakeGit(root: string, answers: Record<string, Answer> = {}) {
  const calls: string[] = [];

  const defaults: Record<string, unknown> = {
    checkoutTop: root,
    status: [],
    fetchOrigin: '',
    originTags: new Map(),
    originUrl: 'git@example.com:shop.git',
    refFormatValid: true,
    refExists: false,
    branchOnOrigin: false,
    commitOf: commit,
    onOrigin: true,
    reachableFrom: false,
    localTagsHolding: [],
    describe: 'v1',
    folderExists: true,
    fileMode: '100755',
    detachedWorktree: undefined,
    removeWorktree: undefined,
    worktrees: [],
    pushTag: undefined,
    createLocalTag: undefined,
    recordPendingTag: undefined,
    deployTags: new Map(),
    localDeployTags: new Map(),
    pendingTags: new Map(),
    dropPendingTag: undefined,
  };

  const git = Object.fromEntries(
    Object.keys(defaults).map((method) => [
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
  ) as unknown as Git;

  return { git, calls };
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
