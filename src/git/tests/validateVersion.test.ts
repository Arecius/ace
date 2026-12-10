import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { createGit } from '@/git/git.ts';
import { ValidateVersion } from '@/git/operations/validateVersion.ts';
import { tracing } from '@/git/tests/fakes.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';

// A Git that answers `--version` with this.
function gitPrinting(answer: Partial<ProcessOutcome>) {
  const requests: string[][] = [];
  const cwds: string[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request.argv);
      cwds.push(request.cwd);

      return Promise.resolve({
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout: '',
        stderr: '',
        truncated: false,
        ...answer,
      });
    },
  };

  return { git: createGit({ runner, signal: new AbortController().signal }), requests, cwds };
}

Deno.test(
  'Git.ValidateVersion reads the version once and lets a supported Git through',
  async () => {
    const { git, requests, cwds } = gitPrinting({ stdout: 'git version 2.36.0\n' });
    const { trace, events } = tracing();

    await runWithTrace(trace, async () => {
      await ValidateVersion.execute({ git, path: '/work/shop' });
      await ValidateVersion.execute({ git, path: '/work/other' });
    });

    assertEquals(requests, [['--version']]);
    assertEquals(cwds, ['/work/shop']);

    assertEquals(events, [
      'Git.ValidateVersion started',
      'Git.ValidateVersion completed',
      'Git.ValidateVersion started',
      'Git.ValidateVersion completed',
    ]);
  },
);

Deno.test('Git.ValidateVersion lets a Git whose version cannot be read through', async () => {
  for (const answer of [{ stdout: 'something else\n' }, { exitCode: 1 }]) {
    const { git, requests } = gitPrinting(answer);

    await ValidateVersion.execute({ git, path: '/work/shop' });

    assertEquals(requests, [['--version']]);
  }
});

Deno.test('Git.ValidateVersion rejects an older Git as git_too_old', async () => {
  const { git } = gitPrinting({ stdout: 'git version 2.35.8 (Apple Git-1)\n' });
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => ValidateVersion.execute({ git, path: '/work/shop' })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_too_old', installed: '2.35.8', minimum: '2.36' }]);
  assertEquals(events, ['Git.ValidateVersion started', 'Git.ValidateVersion rejected']);
});

Deno.test(
  'Git.ValidateVersion rejects a cancelled or timed-out read by its identifier',
  async () => {
    const cases: [string, Partial<ProcessOutcome>][] = [
      ['operation_cancelled', { exitCode: null, cancelled: true }],
      ['operation_timeout', { exitCode: null, timedOut: true }],
    ];

    for (const [error, answer] of cases) {
      const { git } = gitPrinting(answer);

      const rejection = await assertRejects(
        () => ValidateVersion.execute({ git, path: '/work/shop' }),
        Rejection,
      );

      assertEquals(rejection.errors, [{ id: error }]);
    }
  },
);
