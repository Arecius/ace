import { assertEquals } from '@std/assert';
import {} from '@/projects/schemas.ts';
import { generateOperationLabels } from '@/runs/lib/labels.ts';
import { checkNameConflicts } from '@/stacks/lib/ownership.ts';
import { resultOf } from './helpers/result.ts';

// ── Ownership Labels (section 16.3) ───────────────────────────────

Deno.test('operation labels include operation ID', () => {
  const labels = generateOperationLabels('op-uuid-003');

  assertEquals(labels['dev.ace.operation'], 'op-uuid-003');
  assertEquals(Object.keys(labels).length, 1);
});

// ── Endpoint URL Construction (section 15.3) ───────────────────────

// ── Foreign Object Refusal (section 15.4) ──────────────────────────

// ── Deduplicated Owner Sets (section 17.2) ────────────────────────

// ── Source Closure (section 17.2) ──────────────────────────────────

// ── Repository Requires Resolution ────────────────────────────────

// ── Endpoint Port Alignment (section 15.3) ────────────────────────

// ── Endpoint Bindings ─────────────────────────────────────────────

// ── Foreign Same-Name Refusal (checkNameConflicts) ────────────────

Deno.test('checkNameConflicts rejects a foreign container by name', async () => {
  const planned = [{ kind: 'container', name: 'my-web' }];

  const existing = [
    { kind: 'container', name: 'my-web', labels: { 'com.docker.compose.project': 'other' } },
  ];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, [
      { id: 'foreign_resource_conflict', kind: 'container', name: 'my-web' },
    ]);
  }
});

Deno.test('checkNameConflicts accepts a container with our exact labels', async () => {
  const planned = [{ kind: 'container', name: 'my-web' }];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const existing = [{ kind: 'container', name: 'my-web', labels: ourLabels }];

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts accepts a volume with our exact labels', async () => {
  const planned = [{ kind: 'volume', name: 'my-data' }];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const existing = [{ kind: 'volume', name: 'my-data', labels: ourLabels }];

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts rejects a foreign network by name', async () => {
  const planned = [{ kind: 'network', name: 'my-network' }];

  const existing = [
    { kind: 'network', name: 'my-network', labels: { 'com.docker.compose.project': 'other' } },
  ];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors, [
      { id: 'foreign_resource_conflict', kind: 'network', name: 'my-network' },
    ]);
  }
});

Deno.test('checkNameConflicts passes when no existing objects share planned names', async () => {
  const planned = [{ kind: 'container', name: 'new-web' }];

  const existing = [{ kind: 'container', name: 'other-web', labels: {} }];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts handles empty planned list', async () => {
  const planned: Array<{ kind: string; name: string }> = [];

  const existing = [{ kind: 'container', name: 'my-web', labels: {} }];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, true);
});

Deno.test('checkNameConflicts handles empty existing list', async () => {
  const planned = [{ kind: 'container', name: 'my-web' }];

  const existing: Array<{ kind: string; name: string; labels?: Record<string, string> }> = [];

  const ourLabels = { 'com.docker.compose.project': 'ace-shop-feature-0ec0ab31' };

  const result = await resultOf(() => checkNameConflicts(planned, existing, ourLabels));

  assertEquals(result.success, true);
});

// ── Plan/Apply Hash Refusal (verifyInputHash) ─────────────────────
