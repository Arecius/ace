import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { ComposeSchema } from '@/infrastructure/composeModel.ts';
import { resultOf } from './helpers/result.ts';

Deno.test('manifest validation rejects unselected task and repository cycles', () => {
  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'graph-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    repositories: {
      alpha: { path: 'alpha', requires: ['beta'] },
      beta: { path: 'beta', requires: ['alpha'] },
    },
    tasks: {
      alpha: { service: 'web', argv: ['true'], dependsOn: ['beta'] },
      beta: { service: 'web', argv: ['true'], dependsOn: ['alpha'] },
    },
  });

  assertEquals(validateReferences(manifest), ['dependency_cycle']);
});

Deno.test('planner rejects build-owner cycles even when images happen to match', async () => {
  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'graph-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['alpha'] },
    services: {
      alpha: { buildOwner: 'beta' },
      beta: { buildOwner: 'alpha' },
    },
  });

  const model = ComposeSchema.parse({
    services: {
      alpha: { image: 'shared', build: { context: '.' } },
      beta: { image: 'shared', build: { context: '.' } },
    },
  });

  assertEquals(await resultOf(() => plan(manifest, model, ['alpha'])), {
    success: false,
    errors: [{ id: 'dependency_cycle' }],
  });
});

Deno.test('explicit roots do not hide invalid default service references', async () => {
  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'graph-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['missing'] },
  });

  const model = ComposeSchema.parse({ services: { web: { image: 'nginx' } } });

  assertEquals(await resultOf(() => plan(manifest, model, ['web'])), {
    success: false,
    errors: [{ id: 'service_unknown' }],
  });
});
