import { assertEquals } from '@std/assert';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, fixtureProjectName, runAce } from './helpers/derived-project.ts';

// The log lines `--json` writes to standard error: which project each operation line names. The
// command line makes a copy of its trace with the project's id once the project is known, and the
// operations it then runs log to that copy. Selecting the project and the commands that never make
// the copy log no project.

const composeProject = await fixtureProjectName('logged');

const web = {
  name: `${composeProject}-web-1`,
  project: composeProject,
  service: 'web',
  status: 'running',
  hostPorts: { '80/tcp': '38080' },
};

async function logged(args: string[], manifest: string[] = []) {
  const { project } = await createProject('logged', manifest);
  const stack = fakeStack({ containers: [web] });

  const { stderr } = await runAce({
    args: [...args, '--json'],
    cwd: project,
    runner: stack.runner,
  });

  return stderr
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map(
      (line) => JSON.parse(line) as { operation: string; event: string; projectId: string | null },
    )
    .map(({ operation, event, projectId }) => `${operation} ${event} ${projectId}`);
}

Deno.test(
  'a stack command logs the project on the operations that run after it is selected',
  async () => {
    const lines = await logged(['down']);

    assertEquals(
      lines.filter((line) => line.startsWith('Stacks.Down')),
      ['Stacks.Down started shop', 'Stacks.Down completed shop'],
    );

    assertEquals(
      lines
        .filter((line) => line.startsWith('Stacks.Derive'))
        .every((line) => line.endsWith(' null')),
      true,
    );
  },
);

Deno.test('a task run logs the project on the run and its steps', async () => {
  const lines = await logged(
    ['run', 'seed'],
    ['tasks: { seed: { service: web, mode: exec, argv: [seed] } }'],
  );

  assertEquals(
    lines.filter((line) => /^Tasks\.(Run|Exec) /.test(line)),
    [
      'Tasks.Run started shop',
      'Tasks.Exec started shop',
      'Tasks.Exec completed shop',
      'Tasks.Run completed shop',
    ],
  );
});

Deno.test('a workspace command logs no project, as it never made the copy', async () => {
  const lines = await logged(['workspace', 'list']);

  assertEquals(
    lines.some((line) => line.startsWith('Workspaces.List started')),
    true,
  );

  assertEquals(
    lines.filter((line) => line.startsWith('Workspaces.List')),
    ['Workspaces.List started null', 'Workspaces.List completed null'],
  );
});
