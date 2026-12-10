import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runWithTrace } from '@/core/trace.ts';
import type { Compose, Inspection } from '@/docker/docker.ts';
import { Doctor } from '@/diagnostics/operations/doctor.ts';
import { fakeCompose, tracing } from '@/stacks/tests/fakes.ts';
import { fakeDocker, fakeRunner, markerOf, named, withProject } from '@/workspaces/tests/fakes.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

function diagnosing({
  refusal = null,
  objects = {},
  compose = fakeCompose({ refusal }).compose,
}: { compose?: Compose; refusal?: string | null; objects?: Record<string, Inspection[]> } = {}) {
  const { trace, events } = tracing();

  const { docker, inspection } = fakeDocker({
    listed: (kind) => objects[kind] ?? [],
    answer: ([command]) =>
      command === 'compose' ? { exitCode: 1, stderr: 'unknown command\n' } : { stdout: '27.3.1\n' },
  });

  const deps = {
    docker,
    inspection,
    compose,
    runner: fakeRunner('git version 2.47.0\n').runner,
    signal: new AbortController().signal,
  };

  return { deps, trace, events };
}

const tools = {
  docker: { available: true, version: '27.3.1', message: null },
  compose: { available: false, version: null, message: 'unknown command' },
  git: { available: true, version: 'git version 2.47.0', message: null },
};

Deno.test('Diagnostics.Doctor checks only the tools outside a project', () =>
  withProject(async ({ root }) => {
    const { events, deps, trace } = diagnosing();

    assertEquals(
      await runWithTrace(trace, () => Doctor.execute({ ...deps, ...{ directory: root } })),
      { tools, project: null },
    );

    assertEquals(events.at(0), 'Diagnostics.Doctor started');
    assertEquals(events.at(-1), 'Diagnostics.Doctor completed');
  }),
);

Deno.test('Diagnostics.Doctor reports a manifest it cannot read instead of failing', () =>
  withProject(
    async ({ primary }) => {
      const { events, deps, trace } = diagnosing();

      assertEquals(
        await runWithTrace(trace, () => Doctor.execute({ ...deps, ...{ directory: primary } })),
        {
          tools,
          project: {
            id: null,
            manifest: { valid: false, error: { id: 'manifest_invalid' } },
            workspaces: [],
            orphans: [],
            ownerUnknown: [],
            invalidMarkers: [],
            helpWarnings: [],
            parallelTasks: [],
          },
        },
      );

      assertEquals(events.at(-1), 'Diagnostics.Doctor completed');
    },
    { manifest: ['unknown: true'] },
  ),
);

Deno.test('Diagnostics.Doctor reports what is wrong with the workspaces as data', () =>
  withProject(
    async ({ primary, workspaces, feature }) => {
      await Deno.mkdir(join(workspaces, 'broken', '.ace'), { recursive: true });
      await Deno.writeTextFile(join(workspaces, 'broken', '.ace', 'workspace.json'), '{');
      await Deno.mkdir(join(workspaces, 'renamed', '.ace'), { recursive: true });

      await Deno.writeTextFile(
        join(workspaces, 'renamed', '.ace', 'workspace.json'),
        markerOf(primary, 'original'),
      );

      const orphan = named('/old-web-1', {
        [stackLabel]: 'ace-shop-old-11111111',
        [directoryLabel]: join(workspaces, 'old'),
      });

      const { events, deps, trace } = diagnosing({
        refusal: 'compose_output_invalid',
        objects: {
          container: [orphan, orphan],
          volume: [named('old_db')],
        },
      });

      const { project } = await runWithTrace(trace, () =>
        Doctor.execute({ ...deps, ...{ directory: primary } }),
      );

      assertEquals(project?.id, 'shop');
      assertEquals(project?.manifest, { valid: true, error: null });

      assertEquals(project?.workspaces, [
        { name: 'default', path: primary, isolation: [{ id: 'compose_output_invalid' }] },
        { name: 'feature', path: feature, isolation: [{ id: 'compose_output_invalid' }] },
      ]);

      assertEquals(project?.orphans, [
        {
          composeProject: 'ace-shop-old-11111111',
          containers: 2,
          command: 'docker compose --project-name ace-shop-old-11111111 down --remove-orphans',
          volumes: ['old_db'],
          deleteDataCommand: 'docker volume rm old_db',
        },
      ]);

      assertEquals(
        project?.invalidMarkers.sort((left, right) => left.folder.localeCompare(right.folder)),
        [
          { folder: join(workspaces, 'broken'), error: { id: 'workspace_marker_invalid' } },
          { folder: join(workspaces, 'renamed'), error: { id: 'workspace_marker_mismatch' } },
        ],
      );

      assertEquals(project && 'leftoverVolumes' in project, false);
      assertEquals(events.at(-1), 'Diagnostics.Doctor completed');

      // A stack that can be prepared is isolated.
      const soundRun = diagnosing();

      const sound = await runWithTrace(soundRun.trace, () =>
        runWithTrace(soundRun.trace, () =>
          Doctor.execute({ ...soundRun.deps, directory: primary }),
        ),
      );

      assertEquals(
        sound.project?.workspaces.map(({ isolation }) => isolation),
        ['ok', 'ok'],
      );
    },
    { composeFiles: true },
  ),
);

Deno.test('Diagnostics.Doctor gives the exit code of a Compose that refused, and only then', () =>
  withProject(
    async ({ primary }) => {
      const { compose } = fakeCompose({ refusal: 'compose_failed', modelExitCode: 14 });

      const refusedRun = diagnosing({ compose });

      const refused = await runWithTrace(refusedRun.trace, () =>
        runWithTrace(refusedRun.trace, () =>
          Doctor.execute({ ...refusedRun.deps, directory: primary }),
        ),
      );

      assertEquals(refused.composeExitCode, 14);
      assertEquals(Object.keys(refused), ['composeExitCode', 'tools', 'project']);

      const soundRun = diagnosing();

      const sound = await runWithTrace(soundRun.trace, () =>
        runWithTrace(soundRun.trace, () =>
          Doctor.execute({ ...soundRun.deps, directory: primary }),
        ),
      );

      assertEquals('composeExitCode' in sound, false);
      assertEquals(Object.keys(sound), ['tools', 'project']);
    },
    { composeFiles: true },
  ),
);

Deno.test('Diagnostics.Doctor carries a refused workspace listing and names no orphans then', () =>
  withProject(async ({ primary, workspaces, feature }) => {
    const running = named('/feature-web-1', {
      [stackLabel]: 'ace-shop-feature-22222222',
      [directoryLabel]: feature,
    });

    await Deno.chmod(workspaces, 0o000);

    const { deps, trace } = diagnosing({ objects: { container: [running] } });

    const { project } = await runWithTrace(trace, () =>
      Doctor.execute({ ...deps, ...{ directory: primary } }),
    );

    assertEquals(project?.workspacesRefusal, { id: 'permission_required' });
    assertEquals(project?.orphans, []);
    assertEquals(project?.invalidMarkers, []);
    assertEquals(
      project?.workspaces.map(({ name }) => name),
      ['default'],
    );
  }),
);

Deno.test('Diagnostics.Doctor lists a seed snapshot whose checkout is gone', () =>
  withProject(async ({ root, primary }) => {
    const lost = 'ace-shop-default-44444444_db_seedbase';
    const checkout = join(root, 'moved-away');
    const { deps, trace } = diagnosing();

    const { docker } = fakeDocker({
      listed: () => [],
      answer: ([command, subcommand]) =>
        command === 'volume' && subcommand === 'ls'
          ? { stdout: `${lost}\tbase\t\tace-shop-default-44444444\t\t${checkout}` }
          : { stdout: '27.3.1\n' },
    });

    const found = await runWithTrace(trace, () =>
      Doctor.execute({ ...deps, docker, directory: primary }),
    );

    assertEquals(found.project?.unknownSnapshots, [
      { snapshot: lost, checkout, command: `docker volume rm ${lost}` },
    ]);
  }),
);

Deno.test('Diagnostics.Doctor says what an old Git will not do, and when it cannot read one', () =>
  withProject(async ({ root }) => {
    const gitOf = async (printed: string) => {
      const { deps, trace } = diagnosing();
      const { runner } = fakeRunner(printed);

      const found = await runWithTrace(trace, () =>
        Doctor.execute({ ...deps, runner, directory: root }),
      );

      return found.tools.git;
    };

    assertEquals(await gitOf('git version 2.34.1\n'), {
      available: true,
      version: 'git version 2.34.1',
      message: null,
      finding: {
        id: 'git_too_old',
        installed: '2.34.1',
        minimum: '2.36',
        unavailable: ['workspaces', 'init', 'deploys'],
      },
    });

    assertEquals(await gitOf('git version unknown\n'), {
      available: true,
      version: 'git version unknown',
      message: null,
      finding: { id: 'git_version_unreadable', minimum: '2.36' },
    });
  }),
);
