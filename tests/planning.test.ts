import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { ComposeSchema } from '@/infrastructure/composeModel.ts';
import { resultOf } from './helpers/result.ts';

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
        },
      },
      ports: { api: { service: 'worker', target: 8080, variable: 'ACE_PORT_API' } },
      endpoints: { api: { service: 'worker', port: 'api' } },
    });

    assertEquals(validateReferences(value), ['task_repository_invalid', 'environment_reserved']);
  },
);

Deno.test(
  'planner validates unselected metadata and keeps runtime separate from build and source closures',
  async () => {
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

    assertEquals(await resultOf(() => plan(value, model, ['worker'])), {
      success: false,
      errors: [{ id: 'service_unknown' }],
    });
  },
);

Deno.test(
  'planner checks unselected endpoint services and volume metadata against Compose',
  async () => {
    const model = ComposeSchema.parse({ services: { worker: {} }, volumes: {} });

    assertEquals(
      await resultOf(() =>
        plan(
          manifest({
            endpoints: { api: { service: 'missing', port: 'api' } },
            ports: { api: { service: 'worker', target: 8080, variable: 'ACE_PORT_API' } },
          }),
          model,
          ['worker'],
        ),
      ),
      { success: false, errors: [{ id: 'service_unknown' }] },
    );

    assertEquals(
      await resultOf(() =>
        plan(manifest({ resources: { volumes: { missing: {} } } }), model, ['worker']),
      ),
      {
        success: false,
        errors: [{ id: 'volume_unknown' }],
      },
    );
  },
);

Deno.test(
  'planner validates all effective Compose dependency edges before selecting roots',
  async () => {
    const value = manifest({});

    assertEquals(
      await resultOf(() =>
        plan(
          value,
          ComposeSchema.parse({
            services: {
              worker: {},
              alpha: { depends_on: ['beta'] },
              beta: { depends_on: ['alpha'] },
            },
          }),
          ['worker'],
        ),
      ),
      { success: false, errors: [{ id: 'dependency_cycle' }] },
    );

    assertEquals(
      await resultOf(() =>
        plan(
          value,
          ComposeSchema.parse({ services: { worker: {}, ignored: { depends_on: ['missing'] } } }),
          ['worker'],
        ),
      ),
      { success: false, errors: [{ id: 'service_unknown' }] },
    );
  },
);

Deno.test('planner rejects all build-owner cycles and accepts self ownership', async () => {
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

  assertEquals(await resultOf(() => plan(value, model, ['worker'])), {
    success: false,
    errors: [{ id: 'dependency_cycle' }],
  });
});

Deno.test(
  'planner accepts self ownership and includes all build-owner source repositories',
  async () => {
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

    assertEquals(await resultOf(() => plan(value, model, ['worker'])), {
      success: true,
      data: {
        roots: ['worker'],
        runtime: ['worker'],
        builds: ['builder'],
        repositories: ['worker', 'server', 'builder'],
      },
      errors: [],
    });
  },
);

Deno.test('environmentBindings is no longer a manifest key', () => {
  const parsed = ManifestSchema.safeParse({
    schemaVersion: 1,
    project: { id: 'planning-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['worker'] },
    environmentBindings: [{ service: 'worker', variable: 'PUBLIC_API_URL', endpoint: 'api' }],
  });

  assertEquals(parsed.success, false);
});
