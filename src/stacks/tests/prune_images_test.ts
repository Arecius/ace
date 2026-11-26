import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { PruneImages } from '@/stacks/operations/prune-images.ts';
import { composeProject, fakeDocker, tracing } from './fakes.ts';

const request = { projectId: 'shop', composeProject };

// One cached build of the project no container uses, and one image of somebody else.
function images(refused: 'ls' | 'rm' | null = null) {
  return fakeDocker({
    answer: ([first, second]) => {
      if (first === 'image' && second === refused) {
        return { exitCode: 1, stderr: 'refused' };
      }

      if (first === 'image' && second === 'ls') {
        return { stdout: 'sha256:build\nsha256:other\n' };
      }

      if (first === 'image' && second === 'inspect') {
        return {
          stdout: [
            'sha256:build\t100\t["ace-build-shop:abc-3s"]\t{}',
            'sha256:other\t900\t["nginx:latest"]\tnull',
          ].join('\n'),
        };
      }

      return undefined;
    },
  });
}

const decisions = [
  {
    id: 'sha256:build',
    tags: ['ace-build-shop:abc-3s'],
    sizeBytes: 100,
    decision: 'remove',
    reason: 'unused_build',
  },
  {
    id: 'sha256:other',
    tags: ['nginx:latest'],
    sizeBytes: 900,
    decision: 'keep',
    reason: 'foreign_owner',
  },
];

const removed = [{ id: 'sha256:build', tags: ['ace-build-shop:abc-3s'], sizeBytes: 100 }];

Deno.test(
  'Stacks.PruneImages removes the cached builds no container uses, or only says so',
  async () => {
    const applying = images();
    const { trace, events } = tracing();

    assertEquals(
      await runWithTrace(trace, () => PruneImages.execute({ docker: applying.docker, ...request })),
      {
        removed,
        freedBytes: 100,
        kept: 1,
        dryRun: false,
        decisions,
      },
    );

    assertEquals(applying.calls.at(-1), ['image', 'rm', 'ace-build-shop:abc-3s']);
    assertEquals(events, ['Stacks.PruneImages started', 'Stacks.PruneImages completed']);

    const dry = images();

    assertEquals(await PruneImages.execute({ docker: dry.docker, ...request, dryRun: true }), {
      removed,
      freedBytes: 0,
      kept: 1,
      dryRun: true,
      decisions,
    });

    assertEquals(
      dry.calls.some(([, action]) => action === 'rm'),
      false,
    );
  },
);

Deno.test('Stacks.PruneImages rejects when Docker cannot list the images', async () => {
  const { docker, calls } = images('ls');
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => PruneImages.execute({ docker, ...request })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'image_list_failed' }]);
  assertEquals(calls.length, 1);
  assertEquals(events, ['Stacks.PruneImages started', 'Stacks.PruneImages rejected']);
});

Deno.test('Stacks.PruneImages rejects when Docker refuses to remove an image', async () => {
  const { docker } = images('rm');

  const rejection = await assertRejects(
    () => PruneImages.execute({ docker, ...request }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'image_remove_failed' }]);
});
