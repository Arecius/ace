import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/docker.ts';
import { inputHash } from '@/stacks/queries/inputHash.ts';
import { Up } from '@/stacks/operations/up.ts';
import type { BuildDependencies } from '@/stacks/operations/build.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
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
const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

// A project folder whose `web` image has inputs that can be hashed, with the Docker of the shared
// builds: it lists `listing` as the cached builds, and `info` fails so no machine slot is held.
async function withSharedBuilds(
  listing: (hash: string) => string,
  run: (shared: { context: DerivedContext; deps: BuildDependencies }) => Promise<void>,
): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'up-' }));

  try {
    await Deno.writeTextFile(join(folder, 'Dockerfile'), 'FROM scratch\n');

    const shared = contextOf(
      {},
      { project: { root: folder, directory: folder } as unknown as DerivedContext['project'] },
    );

    const hash = (await inputHash(shared, model, 'web')) as string;

    const { docker } = fakeDocker({
      answer: ([first, second]) => {
        if (first === 'info') {
          return { exitCode: 1 };
        }

        return first === 'image' && second === 'ls' ? { stdout: listing(hash) } : undefined;
      },
    });

    await run({
      context: shared,
      deps: { docker, slotsDir: () => join(folder, 'slots'), notice: () => {} },
    });
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

// A stack with these containers before `up`; a `compose up` that succeeds creates `created`.
function upping({
  before = [],
  created = [container('web')],
  answer = () => undefined,
  inspect = () => null,
}: {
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

  const deps = {
    compose,
    docker: fakeDocker({ inspect }).docker,
    inspection: fakeInspection(containers),
  };

  return { deps, commands, events, trace };
}

function rejectionOf(
  stack: ReturnType<typeof upping>,
  services: string[] = [],
  given: Partial<Parameters<typeof Up.execute>[0]> = {},
) {
  return assertRejects(
    () =>
      runWithTrace(stack.trace, () =>
        Up.execute({ ...stack.deps, context, services, conflictRetryMs: 0, ...given }),
      ),
    Rejection,
  );
}

Deno.test(
  'Stacks.Up builds, starts the default services and waits until they are ready',
  async () => {
    const stack = upping();

    assertEquals(
      await runWithTrace(stack.trace, () => Up.execute({ ...stack.deps, context, services: [] })),
      {
        roots: ['web'],
        runtime: ['web'],
        builds: ['web'],
        services: [{ service: 'web', containerId: 'id-web', state: 'ready' }],
        readinessUnverified: false,
      },
    );

    assertEquals(stack.commands, [
      ['build', 'web'],
      ['up', '-d', 'web'],
    ]);

    assertEquals(stack.trace.report, {});
    assertEquals(stack.events, [
      'Stacks.Up started',
      'Stacks.Prepare started',
      'Docker.FetchComposeModel started',
      'Docker.FetchComposeModel completed',
      'Stacks.Prepare completed',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Docker.BuildComposeImages started',
      'Docker.BuildComposeImages completed',
      'Stacks.Launch started',
      'Docker.StartComposeServices started',
      'Docker.StartComposeServices completed',
      'Stacks.Launch completed',
      'Stacks.AwaitReady started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Stacks.AwaitReady completed',
      'Stacks.SyncDeclaredProxy started',
      'Stacks.SyncDeclaredProxy completed',
      'Stacks.Up completed',
    ]);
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

    const rebuilt = await Up.execute({
      ...rebuilding.deps,
      context,
      services: [],
      build: true,
    });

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

  const started = await Up.execute({
    ...winning.deps,
    context,
    services: [],
    conflictRetryMs: 0,
  });

  assertEquals(started.services, [{ service: 'web', containerId: 'id-web', state: 'ready' }]);
});

Deno.test('Stacks.Up rejects when a started service has no container', async () => {
  const rejection = await rejectionOf(upping({ created: [] }));

  assertEquals(rejection.errors, [{ id: 'container_missing' }]);
});

Deno.test('Stacks.Up returns the outcomes of the shared builds, and nothing of them without', () =>
  withSharedBuilds(
    (hash) => `${hash}-12s\n`,
    async ({ context: shared, deps }) => {
      const stack = upping();

      const started = await Up.execute({
        ...stack.deps,
        sharedBuilds: deps,
        context: shared,
        services: [],
      });

      assertEquals(started.buildResults, [
        { service: 'web', outcome: 'reused', seconds: 0, savedSeconds: 12 },
      ]);

      assertEquals(Object.keys(started), [
        'roots',
        'runtime',
        'builds',
        'services',
        'readinessUnverified',
        'buildResults',
      ]);

      assertEquals(stack.commands, [['up', '-d', 'web']]);

      const alone = await Up.execute({ ...upping().deps, context, services: [] });

      assertEquals('buildResults' in alone, false);
    },
  ),
);

Deno.test('Stacks.Up puts the shared builds first in the fields of a refusal after them', () =>
  withSharedBuilds(
    () => '',
    async ({ context: shared, deps }) => {
      const stack = upping({
        answer: ([action]) =>
          action === 'up' ? { exitCode: 1, stderr: 'no such image' } : undefined,
      });

      const rejection = await rejectionOf(stack, [], {
        sharedBuilds: deps,
        context: shared,
      });

      assertEquals(rejection.errors, [{ id: 'compose_failed' }]);

      assertEquals(rejection.fields, {
        builds: [{ service: 'web', outcome: 'built', seconds: 0 }],
        childExitCode: 1,
      });

      assertEquals(Object.keys(rejection.fields), ['builds', 'childExitCode']);

      const without = await rejectionOf(
        upping({
          answer: ([action]) => (action === 'up' ? { exitCode: 1, stderr: 'x' } : undefined),
        }),
      );

      assertEquals(Object.keys(without.fields), ['childExitCode']);
    },
  ),
);
