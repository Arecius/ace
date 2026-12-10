import { assertEquals } from '@std/assert';
import { type Manifest, ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { FetchWorkspaceEnvironment } from '@/projects/operations/fetchWorkspaceEnvironment.ts';
import { resultOf } from './helpers/result.ts';

function workspaceInput(manifest: Manifest, ports: { key: string; port: number }[]) {
  return {
    manifest,
    ports,
    workspaceName: 'default',
    composeProject: 'ace-shop-default-4a8ec259',
    variantName: null,
  };
}

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml'] },
  defaults: { services: ['web'] },
  ports: {
    web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB' },
    admin: { service: 'admin', target: 8080, variable: 'ACE_PORT_ADMIN' },
  },
  endpoints: {
    web: { service: 'web', port: 'web' },
    'admin-ui': { service: 'admin', port: 'admin', scheme: 'https', path: '/login' },
  },
});

Deno.test('each endpoint becomes an ACE_URL variable built from its resolved port', async () => {
  const input = workspaceInput(manifest, [
    { key: 'web', port: 20001 },
    { key: 'admin', port: 20002 },
  ]);

  const result = await resultOf(
    async () => (await FetchWorkspaceEnvironment.execute(input)).urlVariables,
  );

  assertEquals(result, {
    success: true,
    data: {
      ACE_URL_WEB: 'http://127.0.0.1:20001/',
      ACE_URL_ADMIN_UI: 'https://127.0.0.1:20002/login',
    },
    errors: [],
  });
});

Deno.test('an endpoint whose port key has no resolved port is unavailable', async () => {
  assertEquals(
    await resultOf(() =>
      FetchWorkspaceEnvironment.execute(workspaceInput(manifest, [{ key: 'web', port: 20001 }])),
    ),
    {
      success: false,
      errors: [{ id: 'endpoint_unavailable' }],
    },
  );
});

function manifestWithEndpoints(keys: string[]) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB' } },
    endpoints: Object.fromEntries(keys.map((key) => [key, { service: 'web', port: 'web' }])),
  });
}

Deno.test('endpoint keys that normalise to the same variable are an invalid manifest', () => {
  assertEquals(validateReferences(manifestWithEndpoints(['admin-ui', 'admin_ui'])), [
    'endpoint_invalid',
  ]);
});

Deno.test('endpoint keys must start with a lowercase letter and stay lowercase', () => {
  for (const key of ['Web', '1web', '-web', 'we b', 'web.ui']) {
    assertEquals(validateReferences(manifestWithEndpoints([key])), ['endpoint_invalid']);
  }

  assertEquals(validateReferences(manifestWithEndpoints(['web', 'admin-ui', 'api_2'])), []);
});

Deno.test(
  'Projects.FetchWorkspaceEnvironment fails instead of overwriting colliding keys',
  async () => {
    const colliding = manifestWithEndpoints(['admin-ui', 'admin_ui']);

    assertEquals(
      await resultOf(() =>
        FetchWorkspaceEnvironment.execute(workspaceInput(colliding, [{ key: 'web', port: 20001 }])),
      ),
      {
        success: false,
        errors: [{ id: 'endpoint_invalid' }],
      },
    );
  },
);

Deno.test(
  'Projects.FetchWorkspaceEnvironment fills named workspace and variant variables',
  async () => {
    const base = manifestWithEndpoints(['web']);

    const configured = {
      ...base,
      defaults: { ...base.defaults, endpoint: 'web' },
      endpoints: { web: { ...base.endpoints.web, domain: true } },
      variables: {
        IMAGE: '{namespace}',
        IDENTITY: '{project}/{workspace}',
        ORIGIN: 'default',
        TARGET: '{host.web}:{port.web}',
      },
      variants: { local: { variables: { ORIGIN: '{url.web}' } } },
    };

    assertEquals(
      await FetchWorkspaceEnvironment.execute({
        manifest: configured,
        ports: [{ key: 'web', port: 20001 }],
        workspaceName: 'feature',
        composeProject: 'ace-shop-feature-4a8ec259',
        variantName: 'local',
      }),
      {
        endpoints: [
          {
            key: 'web',
            service: 'web',
            portKey: 'web',
            target: 3000,
            hostPort: 20001,
            host: 'shop-feature.localhost',
            scheme: 'https',
            path: '/',
            url: 'https://shop-feature.localhost/',
            hasDomain: true,
            wildcard: false,
            tls: true,
            proxy: true,
          },
        ],
        urlVariables: { ACE_URL_WEB: 'https://shop-feature.localhost/' },
        hostVariables: { ACE_HOST_WEB: 'shop-feature.localhost' },
        projectVariables: {
          IMAGE: 'ace-shop-feature-4a8ec259',
          IDENTITY: 'shop/feature',
          ORIGIN: 'https://shop-feature.localhost/',
          TARGET: 'shop-feature.localhost:20001',
        },
      },
    );
  },
);
