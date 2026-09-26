import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import {
  buildEndpointBindings,
  buildEndpointUrl,
  checkForeignResources,
  checkNameConflicts,
  computeSourceClosure,
  deduplicateOwners,
  generateOperationLabels,
  generateOwnershipLabels,
  mergeLabels,
  resolveRepositoryRequires,
  serializeEndpointUrl,
  validateEndpointPortAlignment,
  verifyInputHash,
} from '@/stacks/ownership.ts';

function manifest(values: Record<string, unknown>) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'ownership-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['worker'] },
    ...values,
  });
}

// ── Ownership Labels (section 16.3) ───────────────────────────────

Deno.test('ownership labels include all required keys', () => {
  const labels = generateOwnershipLabels('inst-uuid-001', 'ws-uuid-002', 'my-project');

  assertEquals(labels['dev.ace.managed'], 'true');
  assertEquals(labels['dev.ace.installation'], 'inst-uuid-001');
  assertEquals(labels['dev.ace.workspace'], 'ws-uuid-002');
  assertEquals(labels['dev.ace.project'], 'my-project');
  assertEquals(Object.keys(labels).length, 4);
});

Deno.test('operation labels include operation ID', () => {
  const labels = generateOperationLabels('op-uuid-003');

  assertEquals(labels['dev.ace.operation'], 'op-uuid-003');
  assertEquals(Object.keys(labels).length, 1);
});

Deno.test('mergeLabels combines ownership and operation labels', () => {
  const ownership = generateOwnershipLabels('inst-001', 'ws-002', 'proj');
  const operation = generateOperationLabels('op-003');

  const merged = mergeLabels(ownership, operation);

  assertEquals(Object.keys(merged).length, 5);
  assertEquals(merged['dev.ace.managed'], 'true');
  assertEquals(merged['dev.ace.operation'], 'op-003');
});

Deno.test('mergeLabels without operation returns ownership only', () => {
  const ownership = generateOwnershipLabels('inst-001', 'ws-002', 'proj');
  const merged = mergeLabels(ownership);

  assertEquals(Object.keys(merged).length, 4);
  assertEquals(merged['dev.ace.project'], 'proj');
});

// ── Endpoint URL Construction (section 15.3) ───────────────────────

Deno.test('endpoint URL uses correct scheme, host, port, and path', () => {
  const url = buildEndpointUrl('http', '127.0.0.1', 8080, '/api/v1');

  assertEquals(url.scheme, 'http');
  assertEquals(url.host, '127.0.0.1');
  assertEquals(url.port, 8080);
  assertEquals(url.path, '/api/v1');
});

Deno.test('endpoint URL normalizes path without leading slash', () => {
  const url = buildEndpointUrl('https', '127.0.0.1', 443, 'api');

  assertEquals(url.path, '/api');
});

Deno.test('endpoint URL serializes to correct string', () => {
  const url = buildEndpointUrl('http', '127.0.0.1', 8080, '/api/v1');
  const serialized = serializeEndpointUrl(url);

  assertEquals(serialized, 'http://127.0.0.1:8080/api/v1');
});

Deno.test('endpoint URL serializes HTTPS with path', () => {
  const url = buildEndpointUrl('https', '127.0.0.1', 443, '/');
  const serialized = serializeEndpointUrl(url);

  assertEquals(serialized, 'https://127.0.0.1:443/');
});

Deno.test('endpoint URL serializes with percent-safe path', () => {
  const url = buildEndpointUrl('http', '127.0.0.1', 8080, '/api%2Fv1');
  const serialized = serializeEndpointUrl(url);

  // URL constructor percent-encodes the path properly.
  assertEquals(serialized.includes('/api%2Fv1'), true);
});

// ── Foreign Object Refusal (section 15.4) ──────────────────────────

Deno.test('checkForeignResources rejects fixed container_name', () => {
  const model = ComposeSchema.parse({
    services: {
      web: { container_name: 'fixed-container' },
      db: {},
    },
  });

  const result = checkForeignResources(model);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['fixed_container_name:web']);
  }
});

Deno.test('checkForeignResources rejects host networking', () => {
  const model = ComposeSchema.parse({
    services: {
      web: { network_mode: 'host' },
      db: {},
    },
  });

  const result = checkForeignResources(model);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['host_networking:web']);
  }
});

Deno.test('checkForeignResources rejects pid/ipc service sharing', () => {
  const model = ComposeSchema.parse({
    services: {
      web: { pid: 'service:db' },
      db: {},
    },
  });

  const result = checkForeignResources(model);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['pid_service:web']);
  }
});

Deno.test('checkForeignResources rejects volumes_from', () => {
  const model = ComposeSchema.parse({
    services: {
      web: { volumes_from: ['db-data'] },
      db: {},
    },
  });

  const result = checkForeignResources(model);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['volumes_from:web']);
  }
});

Deno.test('checkForeignResources rejects external mutable volumes', () => {
  // Add a volume reference to trigger the check.
  const modelWithVolume = ComposeSchema.parse({
    services: { web: { volumes: [{ type: 'volume', target: '/data', source: 'shared' }] } },
    volumes: { shared: { external: true } },
  });

  const result = checkForeignResources(modelWithVolume);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['external_volume:web:shared']);
  }
});

Deno.test('checkForeignResources passes for clean services', () => {
  const model = ComposeSchema.parse({
    services: {
      web: { image: 'nginx' },
      db: {},
    },
  });

  const result = checkForeignResources(model);

  assertEquals(result.success, true);
});

// ── Deduplicated Owner Sets (section 17.2) ────────────────────────

Deno.test('deduplicateOwners resolves build owner chains', () => {
  const m = manifest({
    services: {
      worker: { buildOwner: 'server' },
      server: { buildOwner: 'builder' },
      builder: { buildOwner: 'builder' },
    },
  });

  const model = ComposeSchema.parse({
    services: {
      worker: { image: 'app' },
      server: { image: 'app', build: { context: '.' } },
      builder: { image: 'app', build: { context: '.' } },
    },
  });

  const result = deduplicateOwners(['worker'], m, model);

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data, ['builder']);
  }
});

Deno.test('deduplicateOwners includes services with direct build', () => {
  const m = manifest({});

  const model = ComposeSchema.parse({
    services: {
      web: { image: 'nginx' },
      builder: { build: { context: '.' } },
    },
  });

  const result = deduplicateOwners(['web', 'builder'], m, model);

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data, ['builder']);
  }
});

Deno.test('deduplicateOwners handles no build owners', () => {
  const m = manifest({});

  const model = ComposeSchema.parse({
    services: { web: { image: 'nginx' }, db: {} },
  });

  const result = deduplicateOwners(['web', 'db'], m, model);

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data, []);
  }
});

Deno.test('deduplicateOwners handles cycle by stopping traversal', () => {
  const m = manifest({
    services: {
      alpha: { buildOwner: 'beta' },
      beta: { buildOwner: 'alpha' },
    },
  });

  const model = ComposeSchema.parse({
    services: {
      alpha: { image: 'app' },
      beta: { image: 'app' },
    },
  });

  const result = deduplicateOwners(['alpha'], m, model);

  assertEquals(result.success, true);

  if (result.success) {
    // Cycle should be handled gracefully — no infinite loop.
    assertEquals(result.data, []);
  }
});

// ── Source Closure (section 17.2) ──────────────────────────────────

Deno.test('computeSourceClosure includes runtime and build owner repos', () => {
  const m = manifest({
    repositories: {
      backend: { path: 'backend' },
      builder: { path: 'builder' },
    },
    services: {
      worker: { repositories: ['backend'] },
      server: { buildOwner: 'server', repositories: ['builder'] },
    },
  });

  const result = computeSourceClosure(['worker'], ['server'], m);

  assertEquals(result, ['backend', 'builder']);
});

Deno.test('computeSourceClosure includes definition repository', () => {
  const m = manifest({
    compose: { files: ['compose.yaml'], definitionRepository: 'definition' },
    repositories: { backend: { path: 'backend' } },
    services: { worker: { repositories: ['backend'] } },
  });

  const result = computeSourceClosure(['worker'], [], m);

  assertEquals(result, ['backend', 'definition']);
});

Deno.test('computeSourceClosure handles monorepo shortcut', () => {
  const m = manifest({
    repositories: { app: { path: '.' } },
    services: { worker: {} },
  });

  const result = computeSourceClosure(['worker'], [], m);

  assertEquals(result, ['app']);
});

Deno.test('computeSourceClosure includes task repositories', () => {
  const m = manifest({
    repositories: { backend: { path: 'backend' } },
    services: { worker: { repositories: ['backend'] } },
    tasks: {
      test: { service: 'worker', argv: ['test'], effect: 'read-only' },
    },
  });

  const result = computeSourceClosure(['worker'], [], m);

  assertEquals(result, ['backend']);
});

// ── Repository Requires Resolution ────────────────────────────────

Deno.test('resolveRepositoryRequires resolves transitive requires', () => {
  const m = manifest({
    repositories: {
      backend: { path: 'backend', requires: ['library'] },
      library: { path: 'library' },
    },
  });

  const result = resolveRepositoryRequires(['backend'], m);

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data.sort(), ['backend', 'library']);
  }
});

Deno.test('resolveRepositoryRequires fails on unknown repository', () => {
  const m = manifest({});

  const result = resolveRepositoryRequires(['missing'], m);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['repository_unknown:missing']);
  }
});

// ── Endpoint Port Alignment (section 15.3) ────────────────────────

Deno.test('validateEndpointPortAlignment passes when endpoints match ports', () => {
  const m = manifest({
    ports: { api: { service: 'web', target: 8080, variable: 'ACE_PORT_API' } },
    endpoints: { api: { service: 'web', port: 'api' } },
  });

  const result = validateEndpointPortAlignment(m);

  assertEquals(result.success, true);
});

Deno.test('validateEndpointPortAlignment rejects unknown port reference', () => {
  const m = manifest({
    endpoints: { api: { service: 'web', port: 'missing' } },
  });

  const result = validateEndpointPortAlignment(m);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['port_unknown:api']);
  }
});

Deno.test('validateEndpointPortAlignment rejects HTTP on non-TCP', () => {
  const m = manifest({
    ports: { api: { service: 'web', target: 8080, variable: 'ACE_PORT_API', protocol: 'udp' } },
    endpoints: { api: { service: 'web', port: 'api' } },
  });

  const result = validateEndpointPortAlignment(m);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['http_requires_tcp:api']);
  }
});

Deno.test('validateEndpointPortAlignment rejects service mismatch', () => {
  const m = manifest({
    ports: { api: { service: 'server', target: 8080, variable: 'ACE_PORT_API' } },
    endpoints: { api: { service: 'web', port: 'api' } },
  });

  const result = validateEndpointPortAlignment(m);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['endpoint_port_mismatch:api']);
  }
});

// ── Endpoint Bindings ─────────────────────────────────────────────

Deno.test('buildEndpointBindings generates port variables for service', () => {
  const m = manifest({
    ports: { api: { service: 'web', target: 8080, variable: 'ACE_PORT_API' } },
    endpoints: { api: { service: 'web', port: 'api' } },
  });

  const bindings = buildEndpointBindings(m, 'web', { api: 18080 });

  assertEquals(bindings.length, 1);
  assertEquals(bindings[0].service, 'web');
  assertEquals(bindings[0].variable, 'ACE_PORT_API');
  assertEquals(bindings[0].value, '18080');
});

Deno.test('buildEndpointBindings generates environment bindings for service', () => {
  const m = manifest({
    ports: { api: { service: 'web', target: 8080, variable: 'ACE_PORT_API' } },
    endpoints: { api: { service: 'web', port: 'api', scheme: 'http', path: '/api' } },
    environmentBindings: [{ service: 'web', variable: 'PUBLIC_API_URL', endpoint: 'api' }],
  });

  const bindings = buildEndpointBindings(m, 'web', { api: 18080 });

  assertEquals(bindings.length, 2);
  // First binding is the port variable.
  assertEquals(bindings[0].variable, 'ACE_PORT_API');
  // Second is the environment binding with full URL.
  assertEquals(bindings[1].variable, 'PUBLIC_API_URL');
  assertEquals(bindings[1].value.startsWith('http://'), true);
});

Deno.test('buildEndpointBindings returns empty for unknown service', () => {
  const m = manifest({
    ports: { api: { service: 'web', target: 8080, variable: 'ACE_PORT_API' } },
    endpoints: { api: { service: 'web', port: 'api' } },
  });

  const bindings = buildEndpointBindings(m, 'unknown', {});

  assertEquals(bindings.length, 0);
});

// ── Foreign Same-Name Refusal (checkNameConflicts) ────────────────

Deno.test('checkNameConflicts rejects a foreign container by name', () => {
  const planned = [{ kind: 'container', name: 'my-web' }];

  const existing = [
    { kind: 'container', name: 'my-web', labels: { 'com.docker.compose.project': 'other' } },
  ];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['foreign_resource_conflict:container:my-web']);
  }
});

Deno.test('checkNameConflicts accepts a container with our exact labels', () => {
  const planned = [{ kind: 'container', name: 'my-web' }];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const existing = [{ kind: 'container', name: 'my-web', labels: ourLabels }];

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, true);
});

Deno.test(
  'checkNameConflicts rejects a same-name object labelled for a different workspace',
  () => {
    const planned = [{ kind: 'volume', name: 'my-data' }];

    const otherWorkspaceLabels = generateOwnershipLabels('inst-001', 'ws-other', 'my-project');

    const existing = [{ kind: 'volume', name: 'my-data', labels: otherWorkspaceLabels }];

    const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

    const result = checkNameConflicts(planned, existing, ourLabels);

    assertEquals(result.success, false);

    if (!result.success) {
      assertEquals(result.errors, ['foreign_resource_conflict:volume:my-data']);
    }
  },
);

Deno.test('checkNameConflicts accepts a volume with our exact labels', () => {
  const planned = [{ kind: 'volume', name: 'my-data' }];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const existing = [{ kind: 'volume', name: 'my-data', labels: ourLabels }];

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts rejects a foreign network by name', () => {
  const planned = [{ kind: 'network', name: 'my-network' }];

  const existing = [
    { kind: 'network', name: 'my-network', labels: { 'com.docker.compose.project': 'other' } },
  ];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['foreign_resource_conflict:network:my-network']);
  }
});

Deno.test('checkNameConflicts passes when no existing objects share planned names', () => {
  const planned = [{ kind: 'container', name: 'new-web' }];

  const existing = [{ kind: 'container', name: 'other-web', labels: {} }];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts handles empty planned list', () => {
  const planned: Array<{ kind: string; name: string }> = [];

  const existing = [{ kind: 'container', name: 'my-web', labels: {} }];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts handles empty existing list', () => {
  const planned = [{ kind: 'container', name: 'my-web' }];

  const existing: Array<{ kind: string; name: string; labels?: Record<string, string> }> = [];

  const ourLabels = generateOwnershipLabels('inst-001', 'ws-002', 'my-project');

  const result = checkNameConflicts(planned, existing, ourLabels);

  assertEquals(result.success, true);
});

// ── Plan/Apply Hash Refusal (verifyInputHash) ─────────────────────

Deno.test('verifyInputHash passes when hashes are equal', () => {
  const result = verifyInputHash('abc123', 'abc123');

  assertEquals(result.success, true);
});

Deno.test('verifyInputHash fails when hashes differ', () => {
  const result = verifyInputHash('abc123', 'def456');

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['definition_changed']);
  }
});

Deno.test('verifyInputHash fails when planned hash is empty but current is not', () => {
  const result = verifyInputHash('', 'abc123');

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['definition_changed']);
  }
});

Deno.test('verifyInputHash fails when current hash is empty but planned is not', () => {
  const result = verifyInputHash('abc123', '');

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, ['definition_changed']);
  }
});

Deno.test('verifyInputHash fails when both hashes are empty strings (same = pass)', () => {
  const result = verifyInputHash('', '');

  assertEquals(result.success, true);
});
