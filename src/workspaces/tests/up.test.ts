import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/docker.ts';
import { createGit } from '@/git/git.ts';
import {
  container,
  fakeCompose,
  fakeDocker,
  fakeInspection,
  modelOf,
  tracing,
} from '@/stacks/tests/fakes.ts';
import { sizeScript } from '@/volumes/lib/scripts.ts';
import { type Reached, Up } from '@/workspaces/operations/up.ts';
import { fakeRunner, withProject } from '@/workspaces/tests/fakes.ts';

// Startup tasks that run inside the running `web` service, so no step container is created.
const startup = [
  'tasks:',
  '  migrate: { service: web, mode: exec, argv: [bin/migrate] }',
  '  warm: { service: web, mode: exec, argv: [bin/warm] }',
  'startup: { tasks: [migrate, warm] }',
];

const seeding = ['resources: { volumes: { pgdata: { seed: default } } }'];

const seededModel = (project: string) =>
  modelOf(
    {
      web: {},
      db: { image: 'postgres:18', volumes: [{ type: 'volume', source: 'pgdata', target: '/db' }] },
    },
    { pgdata: { name: `${project}_pgdata` } },
  );

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

// `up` in the folder of the project `shop`. The stack has the containers of `before`; a
// `compose up` that succeeds creates the container of `web`.
function upping(
  directory: string,
  {
    before = [],
    model = modelOf({ web: {} }),
    refusal = null,
    failing = null,
    docker: dockerAnswers = {},
  }: {
    before?: Inspection[];
    model?: NonNullable<Parameters<typeof fakeCompose>[0]>['model'];
    refusal?: string | null;
    // The word of a Compose command that exits with 2.
    failing?: string | null;
    docker?: Parameters<typeof fakeDocker>[0];
  } = {},
) {
  const containers = [...before];
  const located: Reached[] = [];
  const { trace, events } = tracing();

  const { compose, commands } = fakeCompose({
    model,
    refusal,
    answer: (argv): Answer | undefined => {
      if (failing && argv.includes(failing)) {
        return { exitCode: 2 };
      }

      if (argv[0] === 'up') {
        containers.push(container('web'));
      }

      return undefined;
    },
  });

  const { docker, calls } = fakeDocker(dockerAnswers);

  const { runner } = fakeRunner();
  const { signal } = new AbortController();

  const deps = {
    runner,
    signal,
    git: createGit({ runner, signal }),
    located: (reached: Reached) => located.push(reached),
    docker,
    lastingDocker: docker,
    compose,
    inspection: fakeInspection(containers),
  };

  const input = {
    directory,
    workspace: 'feature',
    branches: {},
    services: [],
    build: false,
    confirmSeedCopy: false,
  };

  type Given = Partial<Parameters<typeof Up.execute>[0]>;

  return {
    up: (given: Given = {}) =>
      runWithTrace(trace, () => Up.execute({ ...deps, ...input, ...given })),
    refusal: (given: Given = {}) =>
      assertRejects(
        () => runWithTrace(trace, () => Up.execute({ ...deps, ...input, ...given })),
        Rejection,
      ),
    commands,
    calls,
    events,
    located: () => located.map(({ context, created }) => [context.workspaceName, created]),
    // What a later call resumes from.
    reached: () => located[0],
    trace,
  };
}

// A Docker where the workspace `default` has the volume `pgdata`, held by its running service.
function runningSource() {
  const stops: string[][] = [];
  const sources = new Set<string>();

  const docker: Parameters<typeof fakeDocker>[0] = {
    inspect: (kind, name) => {
      if (kind !== 'volume' || name.includes('-feature-') || !name.endsWith('_pgdata')) {
        return null;
      }

      sources.add(name);

      return { Name: name } as Inspection;
    },
    answer: (argv) => {
      if (argv[0] === 'ps') {
        return { stdout: 'db-1\trunning\t\n' };
      }

      if (argv[0] === 'stop' || argv[0] === 'start') {
        stops.push(argv);
      }

      if (argv[0] !== 'run') {
        return undefined;
      }

      // The size of the source and the room on Docker's disk, in kilobytes; then a listing.
      return { stdout: argv.at(-1) === sizeScript ? '10\n1000\n' : 'dump\n' };
    },
  };

  return { docker, stops, sources };
}

// The log without the steps of finding the project and the plan of its setup.
function steps(events: string[]): string[] {
  const inner =
    /^Workspaces\.(Select|Resolve) |^Projects\.(Load|Setup\.Plan) |^Projects\.Setup planned$/;

  return events.filter((event) => !inner.test(event));
}

const started = {
  workspaceName: 'feature',
  projectId: 'shop',
  services: [{ service: 'web', containerId: 'id-web', state: 'ready' as const }],
  seeded: [],
};

Deno.test('Workspaces.Up sets up, starts the stack, then runs the startup tasks in order', () =>
  withProject(
    async ({ primary }) => {
      const { up, commands, events, located, trace } = upping(primary);

      assertEquals(await up(), { created: false, ...started });

      assertEquals(commands, [
        ['up', '-d', 'web'],
        ['exec', '-T', 'web', 'bin/migrate'],
        ['exec', '-T', 'web', 'bin/warm'],
      ]);

      assertEquals(located(), [['feature', false]]);
      assertEquals(trace.report.setup, { cloned: [], environmentFiles: [] });
      assertEquals(trace.report.readinessUnverified, false);
      assertEquals(trace.report.startupTasks, ['migrate', 'warm']);

      // The notes of the `up` stay ahead of what the tasks write to the report.
      assertEquals(Object.keys(trace.report), [
        'setup',
        'readinessUnverified',
        'startupTasks',
        'task',
        'order',
        'cleanupComplete',
      ]);

      assertEquals([trace.report.task, trace.report.order], ['warm', ['warm']]);

      assertEquals('completed' in trace.report, false);
      assertEquals('halted' in trace.report, false);

      assertEquals(steps(events), [
        'Workspaces.Up started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Stacks.Derive started',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Projects.FetchWorkspaceEnvironment started',
        'Projects.FetchWorkspaceEnvironment completed',
        'Stacks.Derive completed',
        'Workspaces.RestoreCopies started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Projects.FetchComposeEnvironmentFiles started',
        'Projects.FetchComposeEnvironmentFiles completed',
        'Workspaces.RestoreCopies completed',
        'Workspaces.PrepareUp started',
        'Stacks.UpCheck started',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Stacks.UpCheck completed',
        'Projects.Setup started',
        'Projects.Setup completed',
        'Workspaces.PrepareUp completed',
        'Workspaces.SeedVolumes started',
        'Workspaces.SeedVolumes completed',
        'Stacks.Up started',
        'Stacks.Prepare started',
        'Docker.FetchComposeModel started',
        'Docker.FetchComposeModel completed',
        'Stacks.Prepare completed',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Docker.InspectContainer started',
        'Docker.InspectContainer completed',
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
        'Workspaces.RunStartupTasks started',
        'Tasks.CreateRunCounters started',
        'Tasks.CreateRunCounters completed',
        'Tasks.Run started',
        'Stacks.Prepare started',
        'Docker.FetchComposeModel started',
        'Docker.FetchComposeModel completed',
        'Stacks.Prepare completed',
        'Stacks.PlanServices started',
        'Stacks.PlanServices completed',
        'Stacks.PlanServices started',
        'Stacks.PlanServices completed',
        'Runs.HoldAdmission started',
        'Slots.FetchFolder started',
        'Slots.FetchFolder completed',
        'Runs.Open started',
        'Slots.FetchFolder started',
        'Slots.FetchFolder completed',
        'Runs.Open completed',
        'Runs.HoldAdmission completed',
        'Runs.RemoveStandins started',
        'Docker.ListContainerIdsByLabel started',
        'Docker.ListContainerIdsByLabel completed',
        'Runs.RemoveStandins completed',
        'Runs.Recover started',
        'Docker.ListContainerIdsByLabel started',
        'Docker.ListContainerIdsByLabel completed',
        'Runs.Recover completed',
        'Tasks.StartPrerequisites started',
        'Tasks.StartPrerequisites completed',
        'Tasks.RunStep started',
        'Tasks.Exec started',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Docker.ExecComposeService started',
        'Docker.ExecComposeService completed',
        'Tasks.Exec completed',
        'Tasks.RunStep completed',
        'Tasks.Run completed',
        'Tasks.Run started',
        'Stacks.Prepare started',
        'Docker.FetchComposeModel started',
        'Docker.FetchComposeModel completed',
        'Stacks.Prepare completed',
        'Stacks.PlanServices started',
        'Stacks.PlanServices completed',
        'Stacks.PlanServices started',
        'Stacks.PlanServices completed',
        'Runs.HoldAdmission started',
        'Slots.FetchFolder started',
        'Slots.FetchFolder completed',
        'Runs.Open started',
        'Slots.FetchFolder started',
        'Slots.FetchFolder completed',
        'Runs.Open completed',
        'Runs.HoldAdmission completed',
        'Runs.RemoveStandins started',
        'Docker.ListContainerIdsByLabel started',
        'Docker.ListContainerIdsByLabel completed',
        'Runs.RemoveStandins completed',
        'Runs.Recover started',
        'Docker.ListContainerIdsByLabel started',
        'Docker.ListContainerIdsByLabel completed',
        'Runs.Recover completed',
        'Tasks.StartPrerequisites started',
        'Tasks.StartPrerequisites completed',
        'Tasks.RunStep started',
        'Tasks.Exec started',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Docker.ExecComposeService started',
        'Docker.ExecComposeService completed',
        'Tasks.Exec completed',
        'Tasks.RunStep completed',
        'Tasks.Run completed',
        'Workspaces.RunStartupTasks completed',
        'Workspaces.Up completed',
      ]);
    },
    { manifest: startup, prefix: 'up-', composeFiles: true },
  ),
);

Deno.test('Workspaces.Up creates the named workspace that does not exist yet', () =>
  withProject(
    async ({ primary, workspaces }) => {
      const { up, events, located } = upping(primary);
      const given = { workspace: 'review', branches: { api: 'review-1' } };

      // A branch for a repository the project does not declare is the creation's to refuse.
      const { refusal } = upping(primary);

      assertEquals((await refusal(given)).errors, [{ id: 'repository_unknown' }]);

      const created = await up({ workspace: 'review' });

      // With no startup task, the notes of the `up` come beside what it returns, in their order.
      assertEquals(created, {
        created: true,
        ...started,
        workspaceName: 'review',
        setup: { cloned: [], environmentFiles: [] },
        readinessUnverified: false,
        startupTasks: [],
      });

      assertEquals(Object.keys(created).slice(-3), [
        'setup',
        'readinessUnverified',
        'startupTasks',
      ]);

      assertEquals(located(), [['review', true]]);

      assertEquals(
        JSON.parse(await Deno.readTextFile(join(workspaces, 'review', '.ace', 'workspace.json')))
          .workspace,
        'review',
      );

      assertEquals(events.includes('Workspaces.Ensure completed'), true);
      // A workspace made now has no stack to find running.
      assertEquals(events.includes('Stacks.UpCheck started'), false);
    },
    { prefix: 'up-', composeFiles: true },
  ),
);

Deno.test('Workspaces.Up rejects creation-only options on a workspace that exists', () =>
  withProject(
    async ({ primary }) => {
      const { refusal, commands, events, located } = upping(primary);
      const rejection = await refusal({ branches: { api: 'feature-1' } });

      assertEquals(rejection.errors, [{ id: 'arguments_invalid' }]);

      assertEquals(rejection.fields, {
        arguments: {
          problem: '--branch only goes with up -w <name> when it creates that workspace.',
          usage: null,
        },
      });

      assertEquals(commands, []);
      assertEquals(located(), [['feature', false]]);
      assertEquals(events.slice(-1), ['Workspaces.Up rejected']);
    },
    { prefix: 'up-', composeFiles: true },
  ),
);

Deno.test('Workspaces.Up answers with the running stack when there is nothing to start', () =>
  withProject(
    async ({ primary }) => {
      const { up, commands, events } = upping(primary, { before: [container('web')] });

      assertEquals(await up(), { alreadyRunning: true, workspace: 'feature', services: ['web'] });
      // Only a read: the hashes that say whether the definition changed.
      assertEquals(commands, [['config', '--hash', 'web']]);

      assertEquals(steps(events), [
        'Workspaces.Up started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Stacks.Derive started',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Projects.FetchWorkspaceEnvironment started',
        'Projects.FetchWorkspaceEnvironment completed',
        'Stacks.Derive completed',
        'Workspaces.RestoreCopies started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Projects.FetchComposeEnvironmentFiles started',
        'Projects.FetchComposeEnvironmentFiles completed',
        'Workspaces.RestoreCopies completed',
        'Workspaces.PrepareUp started',
        'Stacks.UpCheck started',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Stacks.Prepare started',
        'Docker.FetchComposeModel started',
        'Docker.FetchComposeModel completed',
        'Stacks.Prepare completed',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Stacks.UpCheck rejected',
        'Workspaces.PrepareUp completed',
        'Stacks.SyncDeclaredProxy started',
        'Stacks.SyncDeclaredProxy completed',
        'Stacks.FetchDefinitionChanges started',
        'Stacks.Prepare started',
        'Docker.FetchComposeModel started',
        'Docker.FetchComposeModel completed',
        'Stacks.Prepare completed',
        'Docker.FetchComposeServiceHashes started',
        'Docker.FetchComposeServiceHashes completed',
        'Docker.ListContainersByLabel started',
        'Docker.ListContainersByLabel completed',
        'Stacks.FetchDefinitionChanges completed',
        'Workspaces.Up completed',
      ]);
    },
    { prefix: 'up-', composeFiles: true },
  ),
);

Deno.test('Workspaces.Up stops at the first startup task that fails and names it', () =>
  withProject(
    async ({ primary }) => {
      const { refusal, commands, trace } = upping(primary, { failing: 'bin/migrate' });
      const rejection = await refusal();

      assertEquals(rejection.errors, [{ id: 'task_failed' }]);
      // The task's notes as the report holds them come first, without what is about the task alone.
      assertEquals(rejection.fields, {
        task: 'migrate',
        order: ['migrate'],
        cleanupComplete: true,
        childExitCode: 2,
        startupFailed: 'migrate',
      });

      assertEquals(Object.keys(trace.report), [
        'setup',
        'readinessUnverified',
        'startupTasks',
        'task',
        'order',
        'cleanupComplete',
        'childExitCode',
      ]);

      assertEquals(commands, [
        ['up', '-d', 'web'],
        ['exec', '-T', 'web', 'bin/migrate'],
      ]);

      assertEquals(trace.report.startupTasks, []);
      assertEquals('completed' in trace.report, false);
      assertEquals('halted' in trace.report, false);
    },
    { manifest: startup, prefix: 'up-', composeFiles: true },
  ),
);

Deno.test('Workspaces.Up passes on the seed that needs a yes, and resumes once it has it', () =>
  withProject(
    async ({ primary }) => {
      const { docker, stops, sources } = runningSource();
      const seeded = upping(primary, { model: seededModel, docker });
      const rejection = await seeded.refusal({ seedStrategy: 'copy' });

      assertEquals(rejection.errors, [{ id: 'volume_seed_confirmation_required' }]);
      assertEquals(rejection.fields, { setup: { cloned: [], environmentFiles: [] }, seeded: [] });
      assertEquals(Object.keys(rejection.fields), ['setup', 'seeded']);
      assertEquals(stops, []);
      assertEquals(seeded.commands, []);
      assertEquals(seeded.trace.report, {});

      const before = seeded.events.length;

      // What the refused call had seeded leads the answer of the call that resumes.
      const earlier = {
        key: 'cache',
        target: 'feature_cache',
        from: 'default',
        source: 'ace-shop-default-0000_cache',
        strategy: 'copy' as const,
        paused: [],
      };

      // A branch is refused on a workspace that exists; a call that resumes does not ask again.
      const confirmed = await seeded.up({
        seedStrategy: 'copy',
        branches: { api: 'feature-1' },
        confirmSeedCopy: true,
        resume: { context: seeded.reached().context, created: true },
        seededBefore: [earlier],
      });

      const [source] = sources;

      assertEquals(sources.size, 1);
      assertEquals(/^ace-shop-default-[0-9a-f]+_pgdata$/.test(source), true);

      assertEquals(confirmed, {
        created: true,
        workspaceName: 'feature',
        projectId: 'shop',
        services: [{ service: 'web', containerId: 'id-web', state: 'ready' }],
        seeded: [
          earlier,
          {
            key: 'pgdata',
            target: `${seeded.reached().context.composeProject}_pgdata`,
            from: 'default',
            source,
            strategy: 'copy',
            paused: ['db-1'],
          },
        ],
        readinessUnverified: false,
        startupTasks: [],
      });

      assertEquals(stops, [
        ['stop', 'db-1'],
        ['start', 'db-1'],
      ]);

      assertEquals(seeded.commands, [['up', '-d', 'web']]);
      // Found once: the call that resumes does not report the workspace again.
      assertEquals(seeded.located(), [['feature', false]]);

      // Nothing before the seed runs again: no check of the stack, no setup.
      assertEquals(
        steps(seeded.events.slice(before)).filter((event) => !event.startsWith('Volumes.Copy ')),
        [
          'Workspaces.Up started',
          'Workspaces.SeedVolumes started',
          'Stacks.Prepare started',
          'Docker.FetchComposeModel started',
          'Docker.FetchComposeModel completed',
          'Stacks.Prepare completed',
          'Projects.FetchManifest started',
          'Projects.FetchManifest completed',
          'Git.ListCheckoutsBehind started',
          'Git.ListCheckoutsBehind completed',
          'Git.FetchRepositoryPlace started',
          'Git.FetchRepositoryPlace completed',
          'Projects.FetchManifest started',
          'Projects.FetchManifest completed',
          'Git.FetchRepositoryPlace started',
          'Git.FetchRepositoryPlace completed',
          'Git.FetchLocalSetting started',
          'Git.FetchLocalSetting completed',
          'Projects.FetchComposeName started',
          'Projects.FetchComposeName completed',
          'Stacks.Derive started',
          'Docker.ListContainersByLabel started',
          'Docker.ListContainersByLabel completed',
          'Projects.FetchWorkspaceEnvironment started',
          'Projects.FetchWorkspaceEnvironment completed',
          'Stacks.Derive completed',
          'Volumes.Seed started',
          'Docker.InspectVolume started',
          'Docker.InspectVolume completed',
          'Volumes.SeedVolume started',
          'Docker.InspectVolume started',
          'Docker.InspectVolume completed',
          'Docker.FetchImagePresence started',
          'Docker.FetchImagePresence completed',
          'Docker.ListVolumeContainers started',
          'Docker.ListVolumeContainers completed',
          'Volumes.PickSeedStrategy started',
          'Volumes.PickSeedStrategy completed',
          'Volumes.CopyPaused started',
          'Volumes.RunHelper started',
          'Docker.RunHelperContainer started',
          'Docker.RunHelperContainer completed',
          'Volumes.RunHelper completed',
          'Ace change',
          'Docker.StopContainers started',
          'Docker.StopContainers completed',
          'Docker.InspectVolume started',
          'Docker.InspectVolume completed',
          'Volumes.CreateSeedVolume started',
          'Docker.CreateVolume started',
          'Docker.CreateVolume completed',
          'Volumes.CreateSeedVolume completed',
          'Volumes.RunHelper started',
          'Docker.RunHelperContainer started',
          'Docker.RunHelperContainer completed',
          'Volumes.RunHelper completed',
          'Volumes.RunHelper started',
          'Docker.RunHelperContainer started',
          'Docker.RunHelperContainer completed',
          'Volumes.RunHelper completed',
          'Volumes.RunHelper started',
          'Docker.RunHelperContainer started',
          'Docker.RunHelperContainer completed',
          'Volumes.RunHelper completed',
          'Docker.StartContainers started',
          'Docker.StartContainers completed',
          'Ace change',
          'Volumes.CopyPaused completed',
          'Volumes.SeedVolume completed',
          'Volumes.Seed completed',
          'Workspaces.SeedVolumes completed',
          'Stacks.Up started',
          'Stacks.Prepare started',
          'Docker.FetchComposeModel started',
          'Docker.FetchComposeModel completed',
          'Stacks.Prepare completed',
          'Docker.ListContainersByLabel started',
          'Docker.ListContainersByLabel completed',
          'Docker.InspectContainer started',
          'Docker.InspectContainer completed',
          'Docker.InspectVolume started',
          'Docker.InspectVolume completed',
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
          'Workspaces.Up completed',
        ],
      );
    },
    { manifest: seeding, prefix: 'up-', composeFiles: true },
  ),
);

Deno.test('Workspaces.Up resumed still changes the variant of a stack that runs', () =>
  withProject(
    async ({ primary }) => {
      const { docker } = runningSource();

      const stack = upping(primary, {
        model: seededModel,
        before: [container('web')],
        docker,
      });

      const asked = { seedStrategy: 'copy' as const, variant: { name: 'online', set: {} } };

      assertEquals((await stack.refusal(asked)).errors, [
        { id: 'volume_seed_confirmation_required' },
      ]);

      // The refused call saved the variant asked for; deriving again would take it for the one
      // that runs and find nothing to do.
      const resumed = await stack.up({
        ...asked,
        confirmSeedCopy: true,
        resume: stack.reached(),
      });

      assertEquals('alreadyRunning' in resumed, false);
      assertEquals('seeded' in resumed && resumed.seeded.length, 1);
      assertEquals(stack.commands, [['up', '-d', 'web']]);
    },
    {
      manifest: [...seeding, 'variants: { online: { variables: { SHOP_OFFLINE: "false" } } }'],
      composeFiles: true,
      prefix: 'up-',
    },
  ),
);

Deno.test('Workspaces.Up resumed keeps what the first call set up in the report', () =>
  withProject(
    async ({ primary, feature }) => {
      await Deno.mkdir(join(feature, 'api', '.git'), { recursive: true });
      await Deno.writeTextFile(join(feature, 'api', '.env.example'), 'KEY=value\n');

      const { docker } = runningSource();
      const stack = upping(primary, { model: seededModel, docker });
      const copied = { cloned: [], environmentFiles: [join(feature, 'api', '.env')] };

      const refused = await stack.refusal({ seedStrategy: 'copy' });

      assertEquals(refused.fields.setup, copied);
      assertEquals(Object.keys(refused.fields), ['setup', 'seeded']);

      const resumed = await stack.up({
        seedStrategy: 'copy',
        confirmSeedCopy: true,
        resume: stack.reached(),
      });

      // The call that resumes sets nothing up again: its notes go on from where the first stopped.
      assertEquals('setup' in resumed, false);
      assertEquals(Object.keys(resumed).slice(-2), ['readinessUnverified', 'startupTasks']);

      assertEquals([resumed.readinessUnverified, resumed.startupTasks], [false, []]);

      assertEquals(stack.trace.report, {
        workspaceFiles: [{ workspace: 'feature', path: join(feature, 'api', '.env') }],
        sourceStops: [
          { workspace: 'default', volume: 'pgdata', services: ['db-1'], startedAgain: true },
        ],
      });
    },
    {
      manifest: [
        ...seeding,
        'repositories:',
        '  api: { path: api, environmentFiles: [{ source: .env.example, destination: .env }] }',
      ],
      composeFiles: true,
      prefix: 'up-',
    },
  ),
);

Deno.test('Workspaces.Up passes on what the operations it calls refuse', () =>
  withProject(
    async ({ primary }) => {
      const unprepared = upping(primary, { refusal: 'compose_output_invalid' });

      assertEquals((await unprepared.refusal()).errors, [{ id: 'compose_output_invalid' }]);
      assertEquals(unprepared.events.slice(-2), ['Stacks.Up rejected', 'Workspaces.Up rejected']);

      const unknown = upping(primary);
      const rejection = await unknown.refusal({ variant: { name: 'ghost', set: {} } });

      assertEquals(rejection.errors, [{ id: 'variant_unknown' }]);
      assertEquals(unknown.located(), []);
    },
    { prefix: 'up-', composeFiles: true },
  ),
);
