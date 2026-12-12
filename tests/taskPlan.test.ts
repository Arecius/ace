import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { planTask } from '@/tasks/lib/plan.ts';
import { ComposeSchema } from '@/docker/docker.ts';
import { resultOf } from './helpers/result.ts';

Deno.test('task plan preserves argv and separates target from startup prerequisites', async () => {
  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'task-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['worker'] },
    tasks: {
      test: {
        service: 'test',
        requires: ['test-db'],
        argv: ['deno', 'test'],
        forwardArgs: 'append',
      },
    },
    resources: { volumes: { 'test-data': { purpose: 'test' } } },
  });

  const model = ComposeSchema.parse({
    services: {
      worker: {},
      test: {},
      'test-db': { volumes: [{ type: 'volume', source: 'test-data', target: '/data' }] },
    },
    volumes: { 'test-data': {} },
  });

  const result = await resultOf(() =>
    planTask(manifest, model, 'test', ['one two', '--flag=three', '$(touch sentinel)'], {
      directory: '/',
      inside: [],
    }),
  );

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data.tasks, [
      {
        id: 'test',
        service: 'test',
        mode: 'run',
        argv: ['deno', 'test', 'one two', '--flag=three', '$(touch sentinel)'],
        prerequisites: ['test-db'],
        interactive: false,
        parallel: null,
      },
    ]);

    assertEquals(result.data.startupRoots, ['worker']);
  }
});
