import { assert, assertEquals } from '@std/assert';
import { resolveEndpoints } from '@/projects/lib/endpointUrls.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { ManifestSchema } from '@/projects/projects.ts';

Deno.test('manifest domain validation accepts valid configs and rejects invalid ones', () => {
  const base = {
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'], endpoint: 'web' },
    ports: {
      web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB', preferred: 38080 },
      api: { service: 'web', target: 4000, variable: 'ACE_PORT_API', preferred: 38081 },
    },
    endpoints: {
      web: { service: 'web', port: 'web', domain: { wildcard: true } },
      api: { service: 'web', port: 'api', domain: true },
    },
    variables: {
      APP_HOST: '{host.web}',
      API_URL: '{url.api}',
    },
  };

  const valid = ManifestSchema.safeParse(base);
  assert(valid.success);
  assertEquals(validateReferences(valid.data), []);

  const defaultEndpoints = resolveEndpoints(
    valid.data,
    [
      { key: 'web', port: 38080 },
      { key: 'api', port: 38081 },
    ],
    'default',
  );

  assertEquals(
    defaultEndpoints.map(({ key, host, url, wildcard, tls, proxy }) => ({
      key,
      host,
      url,
      wildcard,
      tls,
      proxy,
    })),
    [
      {
        key: 'web',
        host: 'shop.localhost',
        url: 'https://shop.localhost/',
        wildcard: true,
        tls: true,
        proxy: true,
      },
      {
        key: 'api',
        host: 'api.shop.localhost',
        url: 'https://api.shop.localhost/',
        wildcard: false,
        tls: true,
        proxy: true,
      },
    ],
  );

  const featureEndpoints = resolveEndpoints(
    valid.data,
    [
      { key: 'web', port: 38080 },
      { key: 'api', port: 38081 },
    ],
    'feature',
  );

  assertEquals(featureEndpoints[0].host, 'shop-feature.localhost');
  assertEquals(featureEndpoints[1].host, 'api.shop-feature.localhost');

  // tls with proxy: false is rejected
  const badTls = ManifestSchema.safeParse({
    ...base,
    endpoints: {
      web: { service: 'web', port: 'web', domain: { proxy: false, tls: true } },
    },
    variables: {},
  });

  assert(badTls.success);
  assertEquals(validateReferences(badTls.data), ['endpoint_invalid']);

  // conflicting scheme and tls is rejected
  const badScheme = ManifestSchema.safeParse({
    ...base,
    endpoints: {
      web: { service: 'web', port: 'web', scheme: 'http', domain: { tls: true } },
    },
    variables: {},
  });

  assert(badScheme.success);
  assertEquals(validateReferences(badScheme.data), ['endpoint_invalid']);

  // duplicate host across endpoints is rejected
  const duplicateHost = ManifestSchema.safeParse({
    ...base,
    endpoints: {
      web: { service: 'web', port: 'web', domain: '{base}' },
      api: { service: 'web', port: 'api', domain: '{base}' },
    },
    variables: {},
  });

  assert(duplicateHost.success);
  assertEquals(validateReferences(duplicateHost.data), ['endpoint_invalid']);
});
