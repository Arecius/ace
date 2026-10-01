import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { planTask } from '@/tasks/plan.ts';

Deno.test('task plan preserves argv and separates target from startup prerequisites', () => {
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
        effect: 'writes-test-data',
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

  const result = planTask(manifest, model, 'test', [
    'one two',
    '--flag=three',
    '$(touch sentinel)',
  ]);

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data.tasks, [
      {
        id: 'test',
        service: 'test',
        mode: 'run',
        argv: ['deno', 'test', 'one two', '--flag=three', '$(touch sentinel)'],
        effect: 'writes-test-data',
        affectedVolumes: ['test-data'],
        prerequisites: ['test-db'],
        interactive: false,
      },
    ]);

    assertEquals(result.data.startupRoots, ['worker']);
  }

  manifest.resources.volumes['test-data'].purpose = 'development';
  assertEquals(planTask(manifest, model, 'test', []), {
    success: false,
    errors: ['test_resource_unsafe'],
  });
});
