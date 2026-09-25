import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/validation.ts';
import { ComposeSchema, plan } from '@/stacks/plan.ts';

function manifest(values: Record<string, unknown>) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'planning-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['worker'] },
    ...values,
  });
}

Deno.test(
  'validation rejects task ownership, reserved environment names, and invalid bindings',
  () => {
    const value = manifest({
      repositories: { backend: { path: 'backend' }, library: { path: 'library' } },
      services: { worker: { repositories: ['backend'] } },
      tasks: {
        check: {
          service: 'worker',
          repository: 'library',
          environmentFiles: ['env/test.env'],
          environment: { ACE_NAMESPACE: 'overridden' },
          argv: ['true'],
          effect: 'read-only',
        },
      },
      ports: { api: { service: 'worker', target: 8080, variable: 'ACE_PORT_API' } },
      endpoints: { api: { service: 'worker', port: 'api' } },
      environmentBindings: [{ service: 'missing', variable: 'ACE_PORT_API', endpoint: 'api' }],
    });

    assertEquals(validateReferences(value), ['task_repository_invalid', 'environment_reserved']);
  },
);

Deno.test(
  'planner validates unselected metadata and keeps runtime separate from build and source closures',
  () => {
    const value = manifest({
      repositories: {
        backend: { path: 'backend', requires: ['library'] },
        library: { path: 'library' },
      },
      services: {
        server: { repositories: ['backend'], buildOwner: 'server' },
        worker: { repositories: ['backend'], buildOwner: 'server' },
        ignored: { buildOwner: 'missing' },
      },
    });

    const model = ComposeSchema.parse({
      services: {
        server: { image: 'app', build: { context: '.' } },
        worker: { image: 'app', depends_on: { db: {} } },
        db: {},
      },
    });

    assertEquals(plan(value, model, ['worker']), { success: false, errors: ['service_unknown'] });
  },
);

Deno.test('planner checks unselected endpoint bindings and volume metadata against Compose', () => {
  const model = ComposeSchema.parse({ services: { worker: {} }, volumes: {} });

  assertEquals(
    plan(
      manifest({
        environmentBindings: [{ service: 'missing', variable: 'PUBLIC_API_URL', endpoint: 'api' }],
        endpoints: { api: { service: 'worker', port: 'api' } },
        ports: { api: { service: 'worker', target: 8080, variable: 'ACE_PORT_API' } },
      }),
      model,
      ['worker'],
    ),
    { success: false, errors: ['service_unknown'] },
  );

  assertEquals(plan(manifest({ resources: { volumes: { missing: {} } } }), model, ['worker']), {
    success: false,
    errors: ['volume_unknown'],
  });
});

Deno.test('planner validates all effective Compose dependency edges before selecting roots', () => {
  const value = manifest({});

  assertEquals(
    plan(
      value,
      ComposeSchema.parse({
        services: { worker: {}, alpha: { depends_on: ['beta'] }, beta: { depends_on: ['alpha'] } },
      }),
      ['worker'],
    ),
    { success: false, errors: ['dependency_cycle'] },
  );

  assertEquals(
    plan(
      value,
      ComposeSchema.parse({ services: { worker: {}, ignored: { depends_on: ['missing'] } } }),
      ['worker'],
    ),
    { success: false, errors: ['service_unknown'] },
  );
});

Deno.test('planner validates unselected task affected volumes', () => {
  assertEquals(
    plan(
      manifest({
        tasks: {
          check: {
            service: 'worker',
            argv: ['true'],
            effect: 'read-only',
            affectedVolumes: ['missing'],
          },
        },
      }),
      ComposeSchema.parse({ services: { worker: {} }, volumes: {} }),
      ['worker'],
    ),
    { success: false, errors: ['volume_unknown'] },
  );
});

Deno.test('planner rejects all build-owner cycles and accepts self ownership', () => {
  const value = manifest({
    services: {
      server: { buildOwner: 'server' },
      alpha: { buildOwner: 'beta' },
      beta: { buildOwner: 'alpha' },
    },
  });

  const model = ComposeSchema.parse({
    services: {
      worker: {},
      server: { image: 'app', build: { context: '.' } },
      alpha: { image: 'app', build: { context: '.' } },
      beta: { image: 'app', build: { context: '.' } },
    },
  });

  assertEquals(plan(value, model, ['worker']), {
    success: false,
    errors: ['dependency_cycle'],
  });
});

Deno.test('planner accepts self ownership and includes all build-owner source repositories', () => {
  const value = manifest({
    repositories: {
      worker: { path: 'worker' },
      server: { path: 'server' },
      builder: { path: 'builder' },
    },
    services: {
      worker: { repositories: ['worker'], buildOwner: 'server' },
      server: { repositories: ['server'], buildOwner: 'builder' },
      builder: { repositories: ['builder'], buildOwner: 'builder' },
    },
  });

  const model = ComposeSchema.parse({
    services: {
      worker: { image: 'app' },
      server: { image: 'app', build: { context: '.' } },
      builder: { image: 'app', build: { context: '.' } },
    },
  });

  assertEquals(plan(value, model, ['worker']), {
    success: true,
    data: {
      roots: ['worker'],
      runtime: ['worker'],
      builds: ['builder'],
      repositories: ['worker', 'server', 'builder'],
    },
    errors: [],
  });
});
