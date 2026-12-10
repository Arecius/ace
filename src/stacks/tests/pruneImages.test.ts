import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { PruneImages } from '@/stacks/operations/pruneImages.ts';
import { composeProject, fakeDocker, tracing } from './fakes.ts';

// The name rule of workspaces, which the caller hands in.
const legacySuffixPattern = '^[a-z][a-z0-9_-]{0,39}$';
const request = { projectId: 'shop', composeProject, legacySuffixPattern };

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
    assertEquals(events, [
      'Stacks.PruneImages started',
      'Docker.ListImageIds started',
      'Docker.ListImageIds completed',
      'Docker.ListContainerIds started',
      'Docker.ListContainerIds completed',
      'Docker.FetchImageSizes started',
      'Docker.FetchImageSizes completed',
      'Projects.FetchComposeNameMatch started',
      'Projects.FetchComposeNameMatch completed',
      'Docker.RemoveImages started',
      'Docker.RemoveImages completed',
      'Projects.FetchComposeNameMatch started',
      'Projects.FetchComposeNameMatch completed',
      'Stacks.PruneImages completed',
    ]);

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
  assertEquals(events, [
    'Stacks.PruneImages started',
    'Docker.ListImageIds started',
    'Docker.ListImageIds completed',
    'Stacks.PruneImages rejected',
  ]);
});

Deno.test('Stacks.PruneImages rejects when Docker refuses to remove an image', async () => {
  const { docker } = images('rm');

  const rejection = await assertRejects(
    () => PruneImages.execute({ docker, ...request }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'image_remove_failed' }]);
});

Deno.test('Stacks.PruneImages keeps removals made before a malformed description', async () => {
  const { docker, calls } = fakeDocker({
    answer: ([resource, action]) => {
      if (resource === 'image' && action === 'ls') {
        return { stdout: 'sha256:build\nsha256:broken\n' };
      }

      if (resource === 'image' && action === 'inspect') {
        return {
          stdout:
            'sha256:build\t100\t["ace-build-shop:abc-3s"]\t{}\nsha256:broken\t100\tbroken\t{}',
        };
      }

      return undefined;
    },
  });

  await assertRejects(() => PruneImages.execute({ docker, ...request }), SyntaxError);

  assertEquals(calls.at(-1), ['image', 'rm', 'ace-build-shop:abc-3s']);
});
