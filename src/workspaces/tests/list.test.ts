import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { List } from '@/workspaces/operations/list.ts';
import { fakeDocker, markerOf, named, testRoot, withProject } from '@/workspaces/tests/fakes.ts';

const stackLabel = 'com.docker.compose.project';

Deno.test('Workspaces.List gives default and the named workspaces with what Docker holds', () =>
  withProject(async ({ primary, workspaces, feature }) => {
    for (const name of ['idle', 'paused']) {
      await Deno.mkdir(join(workspaces, name, '.ace'), { recursive: true });

      await Deno.writeTextFile(
        join(workspaces, name, '.ace', 'workspace.json'),
        markerOf(primary, name),
      );
    }

    const stackOf = (workspace: string, folder: string) =>
      FetchComposeName.execute({ project: 'shop', workspace, folder });

    const holds: Record<string, string[] | null> = {
      [await stackOf('default', primary)]: ['running', 'exited'],
      [await stackOf('feature', feature)]: null,
      [await stackOf('idle', join(workspaces, 'idle'))]: [],
      [await stackOf('paused', join(workspaces, 'paused'))]: ['exited'],
    };

    const { inspection, calls } = fakeDocker({
      listed: (_kind, label) =>
        holds[label.replace(`${stackLabel}=`, '')]?.map((Status) => ({
          ...named('web'),
          State: { Status, ExitCode: 0 },
        })) ?? null,
    });

    const { trace, events } = tracing();

    assertEquals(
      await runWithTrace(trace, () => List.execute({ inspection, directory: primary })),
      [
        { name: 'default', path: primary, stack: 'running' },
        { name: 'feature', path: feature, stack: 'unknown' },
        { name: 'idle', path: join(workspaces, 'idle'), stack: 'none' },
        { name: 'paused', path: join(workspaces, 'paused'), stack: 'stopped' },
      ],
    );

    assertEquals(
      calls,
      Object.keys(holds).map((stack) => `list container ${stackLabel}=${stack}`),
    );

    assertEquals(events.at(0), 'Workspaces.List started');
    assertEquals(events.at(-1), 'Workspaces.List completed');
  }),
);

Deno.test('Workspaces.List passes on the refusal of a directory outside any project', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const directory = await Deno.makeTempDir({ dir: testRoot, prefix: 'workspaces-none-' });

  try {
    const { inspection, calls } = fakeDocker();
    const { trace, events } = tracing();

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => List.execute({ inspection, directory })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'project_required' }]);
    assertEquals(calls, []);
    assertEquals(events.at(-1), 'Workspaces.List rejected');
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test(
  'Workspaces.List does not answer an empty list for a missing path met inside its scan',
  () =>
    withProject(async ({ primary, workspaces }) => {
      await Deno.mkdir(join(workspaces, 'ghost', '.ace'), { recursive: true });

      await Deno.writeTextFile(
        join(workspaces, 'ghost', '.ace', 'workspace.json'),
        markerOf('/ghost-primary/shop', 'ghost'),
      );

      // Only the project's own folder resolves: the ghost's primary root and its parents do not.
      const { realPath } = Deno;

      Deno.realPath = ((path: string | URL) =>
        String(path).startsWith(primary)
          ? realPath(path)
          : Promise.reject(new Deno.errors.NotFound('stubbed'))) as typeof Deno.realPath;

      try {
        const { inspection } = fakeDocker();

        const rejection = await assertRejects(
          () =>
            runWithTrace(tracing().trace, () => List.execute({ inspection, directory: primary })),
          Rejection,
        );

        assertEquals(rejection.errors, [{ id: 'workspace_marker_invalid' }]);
      } finally {
        Deno.realPath = realPath;
      }
    }),
);
