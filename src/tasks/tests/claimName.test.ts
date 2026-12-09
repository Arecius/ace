import { assertEquals } from '@std/assert';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/lib/client.ts';
import { fakeDocker, tracing } from '@/stacks/tests/fakes.ts';
import type { RunNotes } from '@/tasks/runState.ts';
import { ClaimName } from '@/tasks/operations/claimName.ts';

const composeProject = 'shop-feature';

const name = 'shop-feature-web-run-1-1';

const holder = (labels: Record<string, string>) =>
  ({ Id: 'holder-1', Name: `/${name}`, Config: { Labels: labels } }) as unknown as Inspection;

const ours = {
  'com.docker.compose.project': composeProject,
  'dev.ace.operation': 'run-1',
  'dev.ace.standin': 'true',
};

function claiming(notes: RunNotes) {
  return {
    composeProject,
    operationLabel: 'run-1',
    name,
    image: 'web',
    deadline: Date.now() + 5000,
    notes,
  };
}

Deno.test('Tasks.ClaimName holds the name with a stand-in and removes it', async () => {
  const { docker, calls } = fakeDocker({
    answer: (argv) => (argv[0] === 'create' ? { stdout: 'holder-1\n' } : undefined),
    inspect: () => holder(ours),
  });

  const { trace, events } = tracing();
  const notes: RunNotes = {};

  const held = await runWithTrace(trace, () => ClaimName.execute({ docker, ...claiming(notes) }));

  assertEquals(held, true);
  assertEquals(notes, {});

  assertEquals(calls, [
    [
      'create',
      '--name',
      name,
      '--label',
      'com.docker.compose.project=shop-feature',
      '--label',
      'dev.ace.operation=run-1',
      '--label',
      'dev.ace.standin=true',
      '--network',
      'none',
      '--pull',
      'never',
      'web',
      'true',
    ],
    ['rm', '--force', 'holder-1'],
  ]);

  assertEquals(events, [
    'Tasks.ClaimName started',
    'Docker.CreateContainer started',
    'Docker.CreateContainer completed',
    'Docker.InspectContainer started',
    'Docker.InspectContainer completed',
    'Docker.RemoveContainers started',
    'Docker.RemoveContainers completed',
    'Tasks.ClaimName completed',
  ]);
});

Deno.test("Tasks.ClaimName does not hold a name another project's container has", async () => {
  const { docker, calls } = fakeDocker({
    answer: (argv) =>
      argv[0] === 'create' ? { exitCode: 1, stderr: 'name is already in use' } : undefined,
    inspect: () => holder({ 'com.docker.compose.project': 'other-project' }),
  });

  const notes: RunNotes = {};

  const held = await runWithTrace(tracing().trace, () =>
    ClaimName.execute({ docker, ...claiming(notes) }),
  );

  assertEquals(held, false);
  assertEquals(notes, {});
  assertEquals(calls.length, 1);
});

Deno.test(
  'Tasks.ClaimName removes a container of the step that has the name, then holds it',
  async () => {
    let creates = 0;

    const { docker, calls } = fakeDocker({
      answer: (argv) => {
        if (argv[0] !== 'create') {
          return undefined;
        }

        creates += 1;

        return creates === 1
          ? { exitCode: 1, stderr: 'name is already in use' }
          : { stdout: 'holder-1\n' };
      },
      inspect: () =>
        creates === 1
          ? holder({ 'com.docker.compose.project': composeProject, 'dev.ace.operation': 'run-1' })
          : holder(ours),
    });

    const notes: RunNotes = {};

    const held = await runWithTrace(tracing().trace, () =>
      ClaimName.execute({ docker, ...claiming(notes) }),
    );

    assertEquals(held, true);
    assertEquals(notes, { removedContainers: ['holder-1'] });
    assertEquals(
      calls.map((argv) => argv[0]),
      ['create', 'rm', 'create', 'rm'],
    );
  },
);
