import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/validation.ts';
import { plan } from '@/stacks/plan.ts';
import { ComposeSchema } from '@/infrastructure/compose-model.ts';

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

Deno.test('planner rejects build-owner cycles even when images happen to match', () => {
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

  assertEquals(plan(manifest, model, ['alpha']), {
    success: false,
    errors: ['dependency_cycle'],
  });
});

Deno.test('explicit roots do not hide invalid default service references', () => {
  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'graph-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['missing'] },
  });

  const model = ComposeSchema.parse({ services: { web: { image: 'nginx' } } });

  assertEquals(plan(manifest, model, ['web']), { success: false, errors: ['service_unknown'] });
});
