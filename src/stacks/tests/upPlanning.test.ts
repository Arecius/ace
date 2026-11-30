import { assertEquals } from '@std/assert';
import {
  isNameConflict,
  plannedResources,
  selectRoots,
  variantChanged,
} from '@/stacks/lib/upPlanning.ts';
import { composeProject, contextOf, modelOf } from './fakes.ts';

Deno.test('selectRoots takes the default services for none, or for `all`, else those named', () => {
  const context = contextOf({ defaults: { services: ['web', 'db'] } });

  assertEquals(selectRoots(context, []), ['web', 'db']);
  assertEquals(selectRoots(context, ['all']), ['web', 'db']);
  assertEquals(selectRoots(context, ['api']), ['api']);
  assertEquals(selectRoots(context, ['api', 'web']), ['api', 'web']);
});

Deno.test('isNameConflict knows what Docker and Compose say about a name taken', () => {
  assertEquals(isNameConflict('Conflict. The container name "/web" is already in use'), true);
  assertEquals(isNameConflict('network ace_default already exists'), true);
  assertEquals(isNameConflict('Conflict. The name "/web" is taken'), true);
  assertEquals(isNameConflict('no such image'), false);
  assertEquals(isNameConflict(''), false);
});

Deno.test('plannedResources names the containers, volumes and networks the stack creates', () => {
  const model = {
    services: {},
    volumes: {
      data: {},
      shared: { external: true },
      named: { name: 'custom-volume' },
    },
    networks: { backend: {}, outside: { external: true } },
  } as unknown as Parameters<typeof plannedResources>[0];

  assertEquals(plannedResources(model, composeProject, ['web', 'db']), [
    { kind: 'container', name: `${composeProject}-web-1` },
    { kind: 'container', name: `${composeProject}-db-1` },
    { kind: 'volume', name: `${composeProject}_data` },
    { kind: 'volume', name: 'custom-volume' },
    { kind: 'network', name: `${composeProject}_backend` },
  ]);

  assertEquals(plannedResources(modelOf({ web: {} }), composeProject, []), []);
});

Deno.test('variantChanged is true only for a running stack asked for another variant', () => {
  const online = { name: 'online', set: {} };
  const offline = { name: 'offline', set: {} };

  assertEquals(variantChanged(contextOf({}, { variant: online, runningVariant: null })), false);
  assertEquals(variantChanged(contextOf({}, { variant: online, runningVariant: online })), false);
  assertEquals(variantChanged(contextOf({}, { variant: online, runningVariant: offline })), true);

  assertEquals(
    variantChanged(
      contextOf({}, { variant: online, runningVariant: { name: 'online', set: { A: '1' } } }),
    ),
    true,
  );
});
