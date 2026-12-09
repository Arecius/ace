import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Clone } from '@/git/operations/clone.ts';
import { fakeGit, tracing } from '@/git/tests/fakes.ts';

Deno.test('Git.Clone clones the remote from the folder the destination goes in', async () => {
  const { git, requests, cwds } = fakeGit({});
  const { trace, events } = tracing();

  await runWithTrace(trace, () =>
    Clone.execute({ git, remote: 'git@example.com:shop.git', destination: '/work/shop' }),
  );

  assertEquals(requests, [
    ['--version'],
    ['clone', '--', 'git@example.com:shop.git', '/work/shop'],
  ]);

  assertEquals(cwds, ['/work', '/work']);
  assertEquals(events, ['Git.Clone started', 'Git.Clone completed']);
});

Deno.test(
  'Git.Clone rejects an unusable remote, and a clone Git refused, as source_missing',
  async () => {
    for (const remote of ['', 'git@example.com:\0shop.git']) {
      const { git, requests } = fakeGit();

      const rejection = await assertRejects(
        () => Clone.execute({ git, remote, destination: '/work/shop' }),
        Rejection,
      );

      assertEquals(rejection.errors, [{ id: 'source_missing' }]);
      assertEquals(requests, []);
    }

    const { git } = fakeGit({ exitCode: 128, stderr: 'fatal: repository not found' });

    const rejection = await assertRejects(
      () => Clone.execute({ git, remote: 'git@example.com:ghost.git', destination: '/work/ghost' }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'source_missing' }]);
    assertEquals(rejection.details?.stderr, 'fatal: repository not found');
  },
);
