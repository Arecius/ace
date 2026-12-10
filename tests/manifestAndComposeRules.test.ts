import { assertEquals } from '@std/assert';
import { type Manifest, ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { FetchWorkspaceEnvironment } from '@/projects/operations/fetchWorkspaceEnvironment.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { ComposeSchema } from '@/docker/docker.ts';
import { resultOf } from './helpers/result.ts';

function workspaceInput(value: Manifest, ports: { key: string; port: number }[]) {
  return {
    manifest: value,
    ports,
    workspaceName: 'default',
    composeProject: 'ace-shop-default-4a8ec259',
    variantName: null,
  };
}

function manifest(values: Record<string, unknown> = {}) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } },
    ...values,
  });
}

// ── Endpoint URLs ─────────────────────────────────────────────────────────

Deno.test('an endpoint path must start with a slash', () => {
  const parsed = ManifestSchema.safeParse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } },
    endpoints: { web: { service: 'web', port: 'web', path: 'api' } },
  });

  assertEquals(parsed.success, false);
});

Deno.test('https on port 443 drops the default port from the URL', async () => {
  const value = manifest({ endpoints: { web: { service: 'web', port: 'web', scheme: 'https' } } });

  assertEquals(
    await resultOf(
      async () =>
        (
          await FetchWorkspaceEnvironment.execute(
            workspaceInput(value, [{ key: 'web', port: 443 }]),
          )
        ).urlVariables,
    ),
    {
      success: true,
      data: { ACE_URL_WEB: 'https://127.0.0.1/' },
      errors: [],
    },
  );
});

Deno.test('a percent-encoded path stays encoded in the URL', async () => {
  const value = manifest({
    endpoints: { web: { service: 'web', port: 'web', path: '/api%2Fv1' } },
  });

  assertEquals(
    await resultOf(
      async () =>
        (
          await FetchWorkspaceEnvironment.execute(
            workspaceInput(value, [{ key: 'web', port: 20001 }]),
          )
        ).urlVariables,
    ),
    {
      success: true,
      data: { ACE_URL_WEB: 'http://127.0.0.1:20001/api%2Fv1' },
      errors: [],
    },
  );
});

// ── Plan: build and source closures ───────────────────────────────────────

Deno.test('a service with a Compose build but no buildOwner is built by the plan', async () => {
  const planned = await resultOf(() =>
    plan(
      manifest(),
      ComposeSchema.parse({ services: { web: { image: 'shop:local', build: { context: '.' } } } }),
      ['web'],
    ),
  );

  assertEquals(planned, {
    success: true,
    data: { roots: ['web'], runtime: ['web'], builds: ['web'], repositories: [] },
    errors: [],
  });
});

Deno.test('the definition repository is always part of the source closure', async () => {
  const value = manifest({
    repositories: { app: { path: 'app' }, definition: { path: 'definition' } },
    services: { web: { repositories: ['app'] } },
    compose: { files: ['compose.yaml'], definitionRepository: 'definition' },
  });

  const planned = await resultOf(() =>
    plan(value, ComposeSchema.parse({ services: { web: { image: 'nginx' } } }), ['web']),
  );

  assertEquals(planned.success && planned.data.repositories, ['app', 'definition']);
});

Deno.test(
  'a single repository at the project root is always part of the source closure',
  async () => {
    const value = manifest({ repositories: { app: { path: '.' } } });

    const planned = await resultOf(() =>
      plan(value, ComposeSchema.parse({ services: { web: { image: 'nginx' } } }), ['web']),
    );

    assertEquals(planned.success && planned.data.repositories, ['app']);

    const nested = manifest({ repositories: { app: { path: 'app' } } });

    assertEquals(
      await resultOf(() =>
        plan(nested, ComposeSchema.parse({ services: { web: { image: 'nginx' } } }), ['web']),
      ),
      {
        success: true,
        data: { roots: ['web'], runtime: ['web'], builds: [], repositories: [] },
        errors: [],
      },
    );
  },
);

// ── Validation ────────────────────────────────────────────────────────────

Deno.test('references to a repository that is not declared are invalid', () => {
  assertEquals(
    validateReferences(manifest({ repositories: { app: { path: 'app', requires: ['ghost'] } } })),
    ['repository_unknown'],
  );

  assertEquals(
    validateReferences(
      manifest({
        repositories: { app: { path: 'app' } },
        services: { web: { repositories: ['ghost'] } },
      }),
    ),
    ['repository_unknown'],
  );

  assertEquals(
    validateReferences(
      manifest({
        repositories: { app: { path: 'app' } },
        compose: { files: ['compose.yaml'], definitionRepository: 'ghost' },
      }),
    ),
    ['repository_unknown'],
  );
});

Deno.test('an endpoint must name a TCP port of its own service', () => {
  const two = {
    web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' },
    dns: { service: 'web', target: 53, variable: 'ACE_PORT_DNS', protocol: 'udp' },
    admin: { service: 'admin', target: 81, variable: 'ACE_PORT_ADMIN' },
  };

  const invalid = (endpoint: Record<string, unknown>) =>
    validateReferences(manifest({ ports: two, endpoints: { web: endpoint } }));

  assertEquals(invalid({ service: 'web', port: 'ghost' }), ['endpoint_invalid']);
  assertEquals(invalid({ service: 'web', port: 'dns' }), ['endpoint_invalid']);
  assertEquals(invalid({ service: 'web', port: 'admin' }), ['endpoint_invalid']);
  assertEquals(invalid({ service: 'web', port: 'web' }), []);
});

Deno.test('interactive must be a boolean', () => {
  const parsed = ManifestSchema.safeParse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    tasks: { shell: { service: 'web', argv: ['sh'], interactive: 'yes' } },
  });

  assertEquals(parsed.success, false);
});

Deno.test(
  'a debugger says how it is reached, with a declared TCP port and a declared variant',
  () => {
    const declared = {
      ports: {
        debugger: { service: 'web', target: 9229, variable: 'ACE_PORT_DEBUGGER' },
        dns: { service: 'web', target: 53, variable: 'ACE_PORT_DNS', protocol: 'udp' },
      },
      variants: { debug: { variables: { WEB_DEBUG: '1' } } },
    };

    const invalid = (entry: Record<string, unknown>) =>
      validateReferences(manifest({ ...declared, debug: { web: entry } }));

    assertEquals(invalid({}), ['debug_invalid']);
    assertEquals(invalid({ terminal: false }), ['debug_invalid']);
    assertEquals(invalid({ port: 'ghost' }), ['debug_invalid']);
    assertEquals(invalid({ port: 'dns' }), ['debug_invalid']);
    assertEquals(invalid({ terminal: true, variant: 'ghost' }), ['debug_invalid']);
    assertEquals(invalid({ terminal: true }), []);
    assertEquals(invalid({ port: 'debugger', variant: 'debug' }), []);
    assertEquals(invalid({ terminal: true, port: 'debugger', variant: 'debug' }), []);
  },
);
