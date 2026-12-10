import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { endpointUrlVariables } from '@/projects/lib/endpointUrls.ts';
import { resultOf } from './helpers/result.ts';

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
  const result = await resultOf(() =>
    endpointUrlVariables(manifest, [
      { key: 'web', port: 20001 },
      { key: 'admin', port: 20002 },
    ]),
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
    await resultOf(() => endpointUrlVariables(manifest, [{ key: 'web', port: 20001 }])),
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

Deno.test('endpointUrlVariables fails instead of overwriting colliding keys', async () => {
  const colliding = manifestWithEndpoints(['admin-ui', 'admin_ui']);

  assertEquals(
    await resultOf(() => endpointUrlVariables(colliding, [{ key: 'web', port: 20001 }])),
    {
      success: false,
      errors: [{ id: 'endpoint_invalid' }],
    },
  );
});
