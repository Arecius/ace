import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Inspection } from '@/docker/docker.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Down, missingVolumeDiagnostics } from '@/stacks/operations/down.ts';
import { composeProject, contextOf, fakeCompose, fakeDocker, modelOf, tracing } from './fakes.ts';

const context = contextOf({
  resources: { volumes: { cache: { persistent: false }, shared: { scope: 'external' } } },
});

const model = modelOf(
  { web: { build: '.' }, db: {} },
  {
    data: { name: `${composeProject}_data` },
    cache: { name: `${composeProject}_cache` },
    shared: { external: true, name: 'shared' },
  },
);

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

const noneOwn = () => Promise.resolve({ own: new Set<string>(), gone: new Set<string>() });

const taskContainers = (argv: string[]) =>
  argv[0] === 'ps' && argv.includes('label=dev.ace.operation');

const standins = (argv: string[]) =>
  argv[0] === 'ps' && argv.includes('label=dev.ace.standin=true');

// A stack with these volumes; `compose down --volumes` deletes them. `docker` and `composing`
// answer the commands a test cares about.
function downing({
  volumes = [`${composeProject}_data`],
  docker: answerDocker = () => undefined,
  composing = () => undefined,
  inspect = () => null,
}: {
  volumes?: string[];
  docker?: (argv: string[]) => Answer | undefined;
  composing?: (argv: string[]) => Answer | undefined;
  inspect?: (name: string) => Inspection | null;
} = {}) {
  const existing = new Set(volumes);
  const { trace, events } = tracing();

  const { compose, commands } = fakeCompose({
    model,
    answer: (argv) => {
      const refused = composing(argv);

      if (!refused && argv.includes('--volumes')) {
        existing.clear();
      }

      return refused;
    },
  });

  const { docker, calls } = fakeDocker({
    answer: answerDocker,
    inspect: (kind, name) => {
      if (kind !== 'volume') {
        return inspect(name);
      }

      return existing.has(name) ? ({ Name: name } as Inspection) : null;
    },
  });

  return { deps: { compose, docker, own: noneOwn }, commands, calls, events, trace };
}

Deno.test('Stacks.Down removes the stack and says which persistent volumes are there', async () => {
  const stack = downing();

  assertEquals(await runWithTrace(stack.trace, () => Down.execute({ ...stack.deps, context })), {
    preservedVolumes: [`${composeProject}_data`],
    missingVolumes: [],
    deletedVolumes: [],
  });

  assertEquals(stack.commands, [['down', '--remove-orphans']]);
  assertEquals(stack.trace.report, {});
  assertEquals(stack.events, [
    'Stacks.Down started',
    'Runs.HoldAdmission started',
    'Slots.FetchFolder started',
    'Slots.FetchFolder completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Runs.ListLive started',
    'Slots.FetchFolder started',
    'Slots.FetchFolder completed',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.ListLive completed',
    'Runs.RemoveStandins started',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.RemoveStandins completed',
    'Runs.Recover started',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.Recover completed',
    'Docker.RemoveComposeProject started',
    'Docker.RemoveComposeProject completed',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Runs.HoldAdmission completed',
    'Stacks.Down completed',
  ]);

  const without = downing({ volumes: [] });

  assertEquals(await Down.execute({ ...without.deps, context }), {
    preservedVolumes: [],
    missingVolumes: [`${composeProject}_data`],
    deletedVolumes: [],
  });

  // The command line makes the report's diagnostics from `missingVolumes`.
  assertEquals(without.trace.report, {});
});

Deno.test('Stacks.Down deletes the stack own volumes on request and says which went', async () => {
  const stack = downing({
    volumes: [`${composeProject}_data`, `${composeProject}_cache`, 'shared'],
  });

  assertEquals(await Down.execute({ ...stack.deps, context, volumes: true }), {
    preservedVolumes: [],
    missingVolumes: [],
    deletedVolumes: [`${composeProject}_data`, `${composeProject}_cache`],
  });

  assertEquals(stack.commands, [['down', '--remove-orphans', '--volumes']]);
});

Deno.test('Stacks.Down says which seed volumes Docker refused to delete', async () => {
  const upper = `${composeProject}_data_seedupper`;

  const stack = downing({
    volumes: [`${composeProject}_data`],
    docker: (argv) => {
      if (argv[0] === 'volume' && argv[1] === 'ls') {
        return { stdout: `${upper}\tupper\tbase\t${composeProject}\t\n` };
      }

      return argv[0] === 'volume' && argv[1] === 'rm'
        ? { exitCode: 1, stderr: 'volume is in use' }
        : undefined;
    },
  });

  assertEquals(await Down.execute({ ...stack.deps, context, volumes: true }), {
    preservedVolumes: [],
    missingVolumes: [],
    deletedVolumes: [`${composeProject}_data`],
    volumesNotRemoved: [upper],
  });
});

Deno.test(
  'Stacks.Down rejects while a task run is live, and cancels only a run it can trust',
  async () => {
    const live = {
      docker: (argv: string[]) => (taskContainers(argv) ? { stdout: 'c1\n' } : undefined),
      inspect: () =>
        ({
          Id: 'c1',
          Config: {
            Labels: {
              'com.docker.compose.project': composeProject,
              'dev.ace.operation': 'run-1',
              'dev.ace.owner': '/elsewhere/owner.sock',
              'dev.ace.task': 'test',
            },
          },
        }) as Inspection,
    };

    const stack = downing(live);

    const running = await assertRejects(
      () => runWithTrace(stack.trace, () => Down.execute({ ...stack.deps, context })),
      Rejection,
    );

    assertEquals(running.errors, [{ id: 'stack_task_running', task: 'test' }]);
    assertEquals(stack.commands, []);
    assertEquals(stack.events, [
      'Stacks.Down started',
      'Runs.HoldAdmission started',
      'Slots.FetchFolder started',
      'Slots.FetchFolder completed',
      'Stacks.Prepare started',
      'Docker.FetchComposeModel started',
      'Docker.FetchComposeModel completed',
      'Stacks.Prepare completed',
      'Runs.ListLive started',
      'Slots.FetchFolder started',
      'Slots.FetchFolder completed',
      'Docker.ListContainerIdsByLabel started',
      'Docker.ListContainerIdsByLabel completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Runs.ListLive completed',
      'Runs.HoldAdmission rejected',
      'Stacks.Down rejected',
    ]);

    const forced = downing(live);

    const untrusted = await assertRejects(
      () => Down.execute({ ...forced.deps, context, force: true }),
      Rejection,
    );

    assertEquals(untrusted.errors, [{ id: 'run_owner_invalid' }]);
    assertEquals(forced.commands, []);
  },
);

Deno.test('Stacks.Down rejects when Docker cannot list the task containers', async () => {
  const stack = downing({
    docker: (argv) => (taskContainers(argv) ? { exitCode: 1, stderr: 'daemon gone' } : undefined),
  });

  const rejection = await assertRejects(() => Down.execute({ ...stack.deps, context }), Rejection);

  assertEquals(rejection.errors, [{ id: 'docker_inspect_failed' }]);

  assertEquals(rejection.details, {
    stderr: 'daemon gone',
    exitCode: 1,
    truncated: false,
    tool: 'docker',
  });
});

Deno.test('Stacks.Down rejects with what is pending when leftovers cannot be removed', async () => {
  const stack = downing({
    docker: (argv) => (standins(argv) ? { exitCode: 1, stderr: 'refused' } : undefined),
  });

  stack.trace.report.cleanupPending = ['earlier'];

  const rejection = await assertRejects(
    () => runWithTrace(stack.trace, () => Down.execute({ ...stack.deps, context })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'cleanup_incomplete' }]);

  assertEquals(rejection.fields, {
    cleanupComplete: false,
    cleanupPending: [
      'earlier',
      `com.docker.compose.project=${composeProject},dev.ace.standin=true`,
    ],
  });

  assertEquals(stack.commands, []);
});

Deno.test('Stacks.Down rejects with the exit code of Compose when it refuses', async () => {
  const stack = downing({ composing: () => ({ exitCode: 2, stderr: 'network in use' }) });
  const rejection = await assertRejects(() => Down.execute({ ...stack.deps, context }), Rejection);

  assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 2 });

  assertEquals(rejection.details, {
    stderr: 'network in use',
    exitCode: 2,
    truncated: false,
    tool: 'docker compose',
  });
});

Deno.test(
  'Stacks.Down removes the built images by tag, and rejects when Docker refuses',
  async () => {
    const tag = `${composeProject}-web`;
    const listing = (argv: string[]) => argv[0] === 'image' && argv[1] === 'ls';
    const removing = (argv: string[]) => argv[0] === 'image' && argv[1] === 'rm';

    const stack = downing({
      docker: (argv) => (listing(argv) ? { stdout: 'sha256:web\n' } : undefined),
    });

    await Down.execute({ ...stack.deps, context, rmi: 'local' });

    assertEquals(
      stack.calls.filter(([first]) => first === 'image'),
      [
        ['image', 'ls', '--quiet', tag],
        ['image', 'rm', tag],
      ],
    );

    const unlisted = downing({
      docker: (argv) => (listing(argv) ? { exitCode: 1, stderr: 'no list' } : undefined),
    });

    const list = await assertRejects(
      () => Down.execute({ ...unlisted.deps, context, rmi: 'local' }),
      Rejection,
    );

    assertEquals(list.errors, [{ id: 'image_list_failed' }]);
    assertEquals(list.details?.stderr, 'no list');

    const kept = downing({
      docker: (argv) => {
        if (listing(argv)) {
          return { stdout: 'sha256:web\n' };
        }

        return removing(argv) ? { exitCode: 1, stderr: 'image is in use' } : undefined;
      },
    });

    const remove = await assertRejects(
      () => Down.execute({ ...kept.deps, context, rmi: 'local' }),
      Rejection,
    );

    assertEquals(remove.errors, [{ id: 'image_remove_failed' }]);
    assertEquals(remove.details?.stderr, 'image is in use');
  },
);

Deno.test('each missing volume of a down is one volume_missing diagnostic, in order', () => {
  assertEquals(missingVolumeDiagnostics(['shop_db', 'shop_cache']), [
    { id: 'volume_missing', volume: 'shop_db' },
    { id: 'volume_missing', volume: 'shop_cache' },
  ]);

  assertEquals(missingVolumeDiagnostics([]), []);
});
