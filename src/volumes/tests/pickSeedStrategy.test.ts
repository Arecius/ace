import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { reflinkProbeScript } from '@/volumes/lib/scripts.ts';
import { PickSeedStrategy } from '@/volumes/operations/pickSeedStrategy.ts';
import { fakeDocker, runs } from './fakeDocker.ts';

Deno.test(
  'Volumes.PickSeedStrategy chooses a reflink and refuses unsupported forced strategies',
  async () => {
    const fake = fakeDocker();

    const input = {
      docker: fake.tools.docker,
      composeProject: 'workspace',
      source: 'source',
      image: 'image',
    };

    assertEquals(await PickSeedStrategy.execute(input), 'reflink');

    const noReflink = fakeDocker({
      answer: (argv) => (runs(argv, reflinkProbeScript) ? { exitCode: 75 } : undefined),
    });

    const rejection = await assertRejects(
      () =>
        PickSeedStrategy.execute({ ...input, docker: noReflink.tools.docker, strategy: 'reflink' }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'volume_reflink_unavailable' }]);

    const overlay = await assertRejects(
      () => PickSeedStrategy.execute({ ...input, strategy: 'overlay' }),
      Rejection,
    );

    assertEquals(overlay.errors, [{ id: 'volume_overlay_unavailable' }]);
  },
);

Deno.test('Volumes.PickSeedStrategy passes on failed probe setup and helpers', async () => {
  for (const [answer, id] of [
    [(a: string[]) => (a[1] === 'create' ? { exitCode: 1 } : undefined), 'volume_copy_failed'],
    [
      (a: string[]) => (runs(a, reflinkProbeScript) ? { exitCode: 127 } : undefined),
      'volume_copy_tool_missing',
    ],
  ] as const) {
    const fake = fakeDocker({ answer });

    const rejection = await assertRejects(
      () =>
        PickSeedStrategy.execute({
          docker: fake.tools.docker,
          composeProject: 'workspace',
          source: 'source',
          image: 'image',
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id }]);
  }
});
