import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Inspection } from '@/infrastructure/docker.ts';
import { createUp } from '@/stacks/operations/up.ts';
import type { BuildResult, SharedBuilds } from '@/stacks/shared-builds.ts';
import {
  composeProject,
  container,
  contextOf,
  fakeCompose,
  fakeDocker,
  fakeInspection,
  modelOf,
  tracing,
} from './fakes.ts';

const context = contextOf();
const model = modelOf({ web: { build: '.' }, db: {} });

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

// A stack with these containers before `up`; a `compose up` that succeeds creates `created`.
function upping({
  before = [],
  created = [container('web')],
  answer = () => undefined,
  inspect = () => null,
  built,
}: {
  built?: BuildResult[];
  before?: Inspection[];
  created?: Inspection[];
  answer?: (argv: string[]) => Answer | undefined;
  inspect?: (kind: string, name: string) => Inspection | null;
} = {}) {
  const containers = [...before];
  const { trace, events } = tracing();

  const { compose, commands } = fakeCompose({
    model,
    answer: (argv) => {
      const refused = answer(argv);

      if (!refused && argv[0] === 'up') {
        containers.push(...created);
      }

      return refused;
    },
  });

  const Up = createUp({
    compose,
    docker: fakeDocker({ inspect }).docker,
    inspection: fakeInspection(containers),
    sharedBuilds: built
      ? ({ prepare: () => Promise.resolve(built) } as unknown as SharedBuilds)
      : undefined,
    trace,
  });

  return { Up, commands, events, trace };
}

function rejectionOf(stack: ReturnType<typeof upping>, services: string[] = []) {
  return assertRejects(
    () => stack.Up.execute({ context, services, conflictRetryMs: 0 }),
    Rejection,
  );
}

Deno.test(
  'Stacks.Up builds, starts the default services and waits until they are ready',
  async () => {
    const stack = upping();

    assertEquals(await stack.Up.execute({ context, services: [] }), {
      roots: ['web'],
      runtime: ['web'],
      builds: ['web'],
      services: [{ service: 'web', containerId: 'id-web', state: 'ready' }],
      readinessUnverified: false,
    });

    assertEquals(stack.commands, [
      ['build', 'web'],
      ['up', '-d', 'web'],
    ]);

    assertEquals(stack.trace.report, {});
    assertEquals(stack.events, ['Stacks.Up started', 'Stacks.Up completed']);
  },
);

Deno.test('Stacks.Up rejects `all` named together with services', async () => {
  const stack = upping();
  const rejection = await rejectionOf(stack, ['all', 'web']);

  assertEquals(rejection.errors, [{ id: 'arguments_invalid' }]);
  assertEquals(stack.commands, []);
  assertEquals(stack.events, ['Stacks.Up started', 'Stacks.Up rejected']);
});

Deno.test(
  'Stacks.Up rejects a stack whose services already run, unless it must rebuild',
  async () => {
    const running = upping({ before: [container('web')], created: [] });
    const rejection = await rejectionOf(running);

    assertEquals(rejection.errors, [
      { id: 'stack_already_running', workspace: 'feature', services: 'web' },
    ]);

    assertEquals(running.commands, []);

    const rebuilding = upping({ before: [container('web')], created: [] });
    const rebuilt = await rebuilding.Up.execute({ context, services: [], build: true });

    assertEquals(rebuilt.runtime, ['web']);

    assertEquals(rebuilding.commands, [
      ['build', 'web'],
      ['up', '-d', 'web'],
    ]);
  },
);

Deno.test('Stacks.Up rejects an object of its name that another Compose project owns', async () => {
  const stack = upping({
    inspect: (kind, name) =>
      kind === 'container' && name === `${composeProject}-web-1`
        ? ({ Config: { Labels: { 'com.docker.compose.project': 'someone-else' } } } as Inspection)
        : null,
  });

  const rejection = await rejectionOf(stack);

  assertEquals(rejection.errors, [
    { id: 'foreign_resource_conflict', kind: `container`, name: `${composeProject}-web-1` },
  ]);

  assertEquals(stack.commands, []);
});

Deno.test('Stacks.Up rejects with the exit code of Compose when it refuses', async () => {
  const stack = upping({
    answer: ([action]) => (action === 'up' ? { exitCode: 1, stderr: 'no such image' } : undefined),
  });

  const rejection = await rejectionOf(stack);

  assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 1 });

  assertEquals(rejection.details, {
    stderr: 'no such image',
    exitCode: 1,
    truncated: false,
    tool: 'docker compose',
  });
});

Deno.test('Stacks.Up tries a name conflict once more, then rejects with it', async () => {
  const conflict = { exitCode: 1, stderr: 'Conflict. The container name "/web" is already in use' };

  const losing = upping({ answer: ([action]) => (action === 'up' ? conflict : undefined) });
  const rejection = await rejectionOf(losing);

  assertEquals(rejection.errors, [{ id: 'stack_start_conflict' }]);
  assertEquals(rejection.fields, { childExitCode: 1 });
  assertEquals(rejection.details?.stderr, conflict.stderr);

  assertEquals(losing.commands, [
    ['build', 'web'],
    ['up', '-d', 'web'],
    ['up', '-d', 'web'],
  ]);

  let attempts = 0;

  const winning = upping({
    answer: ([action]) => {
      attempts += action === 'up' ? 1 : 0;

      return action === 'up' && attempts === 1 ? conflict : undefined;
    },
  });

  const started = await winning.Up.execute({ context, services: [], conflictRetryMs: 0 });

  assertEquals(started.services, [{ service: 'web', containerId: 'id-web', state: 'ready' }]);
});

Deno.test('Stacks.Up rejects when a started service has no container', async () => {
  const rejection = await rejectionOf(upping({ created: [] }));

  assertEquals(rejection.errors, [{ id: 'container_missing' }]);
});

Deno.test(
  'Stacks.Up returns the outcomes of the shared builds, also when there are none',
  async () => {
    const built: BuildResult[] = [
      { service: 'web', outcome: 'reused', seconds: 0, savedSeconds: 12 },
    ];

    const sharing = upping({ built });
    const started = await sharing.Up.execute({ context, services: [] });

    assertEquals(started.buildResults, built);
    assertEquals(Object.keys(started), [
      'roots',
      'runtime',
      'builds',
      'services',
      'readinessUnverified',
      'buildResults',
    ]);

    const empty = await upping({ built: [] }).Up.execute({ context, services: [] });

    assertEquals(empty.buildResults, []);

    const alone = await upping().Up.execute({ context, services: [] });

    assertEquals('buildResults' in alone, false);
  },
);

Deno.test(
  'Stacks.Up puts the shared builds first in the fields of a refusal after them',
  async () => {
    const built: BuildResult[] = [{ service: 'web', outcome: 'built', seconds: 3 }];

    const stack = upping({
      built,
      answer: ([action]) =>
        action === 'up' ? { exitCode: 1, stderr: 'no such image' } : undefined,
    });

    const rejection = await rejectionOf(stack);

    assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
    assertEquals(rejection.fields, { builds: built, childExitCode: 1 });
    assertEquals(Object.keys(rejection.fields), ['builds', 'childExitCode']);

    const without = await rejectionOf(
      upping({
        answer: ([action]) => (action === 'up' ? { exitCode: 1, stderr: 'x' } : undefined),
      }),
    );

    assertEquals(Object.keys(without.fields), ['childExitCode']);
  },
);
