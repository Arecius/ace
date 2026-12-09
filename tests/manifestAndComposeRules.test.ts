import { assertEquals } from '@std/assert';
import { checkIsolation } from '@/stacks/lib/isolation.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { endpointUrlVariables } from '@/stacks/lib/endpointUrls.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { ComposeSchema } from '@/infrastructure/composeModel.ts';
import { resultOf } from './helpers/result.ts';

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

  assertEquals(await resultOf(() => endpointUrlVariables(value, [{ key: 'web', port: 443 }])), {
    success: true,
    data: { ACE_URL_WEB: 'https://127.0.0.1/' },
    errors: [],
  });
});

Deno.test('a percent-encoded path stays encoded in the URL', async () => {
  const value = manifest({
    endpoints: { web: { service: 'web', port: 'web', path: '/api%2Fv1' } },
  });

  assertEquals(await resultOf(() => endpointUrlVariables(value, [{ key: 'web', port: 20001 }])), {
    success: true,
    data: { ACE_URL_WEB: 'http://127.0.0.1:20001/api%2Fv1' },
    errors: [],
  });
});

// ── Isolation refusals ────────────────────────────────────────────────────

const published = { target: 80, published: '20000', host_ip: '127.0.0.1', protocol: 'tcp' };

function isolation(services: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return checkIsolation({
    manifest: manifest(),
    projectRoot: '/work/shop',
    composeProject: 'ace-shop-default-abcd1234',
    model: ComposeSchema.parse({
      services: { web: { image: 'nginx', ports: [published], ...services } },
      ...extra,
    }),
    reservations: [{ key: 'web', host: '127.0.0.1', port: 20000 }],
  });
}

Deno.test('a clean model has no isolation errors', async () => {
  assertEquals(await isolation({}), []);
});

Deno.test('a fixed container_name is refused', async () => {
  assertEquals(await isolation({ container_name: 'shared-web' }), ['compose_feature_unsupported']);
});

Deno.test('host networking and shared namespaces are refused', async () => {
  for (const sharing of [
    { network_mode: 'host' },
    { network_mode: 'service:db' },
    { pid: 'host' },
    { pid: 'service:db' },
    { ipc: 'service:db' },
  ]) {
    assertEquals(
      await isolation(sharing),
      ['compose_feature_unsupported'],
      JSON.stringify(sharing),
    );
  }
});

Deno.test('volumes_from is refused', async () => {
  assertEquals(await isolation({ volumes_from: ['db'] }), ['compose_feature_unsupported']);
});

Deno.test('an external volume where the manifest says workspace scope is refused', async () => {
  assertEquals(await isolation({}, { volumes: { records: { name: 'shared', external: true } } }), [
    'resource_scope_invalid',
  ]);
});

Deno.test('a volume or network outside the workspace namespace is refused', async () => {
  assertEquals(await isolation({}, { volumes: { records: { name: 'shared_records' } } }), [
    'resource_ownership_unknown',
  ]);

  assertEquals(await isolation({}, { networks: { default: { name: 'bridge' } } }), [
    'resource_ownership_unknown',
  ]);

  assertEquals(
    await isolation(
      {},
      {
        volumes: { records: { name: 'ace-shop-default-abcd1234_records' } },
        networks: { default: { name: 'ace-shop-default-abcd1234_default' } },
      },
    ),
    [],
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
