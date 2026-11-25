import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { composeProjectName } from '@/projects/compose-name.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { createList } from '@/workspaces/operations/list.ts';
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
      composeProjectName({ project: 'shop', workspace, folder });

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

    assertEquals(await createList({ inspection, trace }).execute({ directory: primary }), [
      { name: 'default', path: primary, stack: 'running' },
      { name: 'feature', path: feature, stack: 'unknown' },
      { name: 'idle', path: join(workspaces, 'idle'), stack: 'none' },
      { name: 'paused', path: join(workspaces, 'paused'), stack: 'stopped' },
    ]);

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
      () => createList({ inspection, trace }).execute({ directory }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'project_required' }]);
    assertEquals(calls, []);
    assertEquals(events.at(-1), 'Workspaces.List rejected');
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
