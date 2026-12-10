import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { listingScript } from '@/volumes/lib/scripts.ts';
import { LayerOverlay } from '@/volumes/operations/layerOverlay.ts';
import { fakeDocker, runs } from './fakeDocker.ts';

Deno.test('Volumes.LayerOverlay creates and checks an overlay', async () => {
  const fake = fakeDocker({
    answer: (a) =>
      a[0] === 'volume' && a[1] === 'inspect' ? { stdout: `/volumes/${a.at(-1)}` } : undefined,
  });

  await LayerOverlay.execute({
    docker: fake.tools.docker,
    composeProject: 'workspace',
    key: 'db',
    target: 'target',
    base: 'base',
    image: 'image',
  });

  assertEquals(fake.existing.has('target'), true);
});

Deno.test('Volumes.LayerOverlay removes a mismatched overlay', async () => {
  const fake = fakeDocker({
    answer: (a) => {
      if (a[0] === 'volume' && a[1] === 'inspect') {
        return { stdout: `/volumes/${a.at(-1)}` };
      }

      return runs(a, listingScript, 'target') ? { stdout: 'different' } : undefined;
    },
  });

  const rejection = await assertRejects(
    () =>
      LayerOverlay.execute({
        docker: fake.tools.docker,
        composeProject: 'workspace',
        key: 'db',
        target: 'target',
        base: 'base',
        image: 'image',
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'volume_copy_mismatch' }]);
  assertEquals(fake.existing.has('target'), false);
});

Deno.test('Volumes.LayerOverlay passes on Docker and helper failures', async () => {
  for (const [answer, id] of [
    [(a: string[]) => (a[1] === 'create' ? { exitCode: 1 } : undefined), 'volume_copy_failed'],
    [(a: string[]) => (a[0] === 'run' ? { exitCode: 127 } : undefined), 'volume_copy_tool_missing'],
    [
      (a: string[]) => (a[0] === 'volume' && a[1] === 'inspect' ? { stdout: 'bad' } : undefined),
      'docker_inspect_failed',
    ],
  ] as const) {
    const fake = fakeDocker({ answer });

    const rejection = await assertRejects(
      () =>
        LayerOverlay.execute({
          docker: fake.tools.docker,
          composeProject: 'workspace',
          key: 'db',
          target: 'target',
          base: 'base',
          image: 'image',
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id }]);
  }
});
