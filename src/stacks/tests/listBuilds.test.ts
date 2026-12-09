import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { ListBuilds } from '@/stacks/operations/listBuilds.ts';
import { fakeDocker, tracing } from './fakes.ts';

const hash = 'c'.repeat(32);

Deno.test('Stacks.ListBuilds gives each cached build of the repository by its hash', async () => {
  const { docker, calls } = fakeDocker({
    answer: () => ({ stdout: `${hash}-9s\nlatest\n` }),
  });

  const { trace, events } = tracing();

  const builds = await runWithTrace(trace, () =>
    ListBuilds.execute({ docker, repository: 'ace-build-shop' }),
  );

  assertEquals(builds, new Map([[hash, { tag: `${hash}-9s`, seconds: 9 }]]));
  assertEquals(calls, [['image', 'ls', '--format', '{{.Tag}}', 'ace-build-shop']]);
  assertEquals(events, [
    'Stacks.ListBuilds started',
    'Docker.ListImageTags started',
    'Docker.ListImageTags completed',
    'Stacks.ListBuilds completed',
  ]);
});

Deno.test('Stacks.ListBuilds gives no builds for a repository with none', async () => {
  const { docker } = fakeDocker();

  assertEquals(await ListBuilds.execute({ docker, repository: 'ace-build-shop' }), new Map());
});

Deno.test('Stacks.ListBuilds rejects when Docker cannot list the images', async () => {
  const { docker } = fakeDocker({ answer: () => ({ exitCode: 1, stderr: 'daemon down' }) });
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => ListBuilds.execute({ docker, repository: 'ace-build-shop' })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'image_list_failed' }]);
  assertEquals(events, [
    'Stacks.ListBuilds started',
    'Docker.ListImageTags started',
    'Docker.ListImageTags completed',
    'Stacks.ListBuilds rejected',
  ]);
});
