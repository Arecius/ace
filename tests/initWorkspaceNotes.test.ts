import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { envelope, git, runAce, testRoot } from './helpers/derivedProject.ts';

const compose = `services:
  web:
    image: nginx:1.27-alpine
`;

const identity = ['-c', 'user.name=acme', '-c', 'user.email=acme@example.com'];

// A project in `services/api` of a repository `acme`, whose workspaces folder another clone,
// `acme-old`, already keeps a workspace in.
async function withSharedFolder(run: (base: string, project: string) => Promise<void>) {
  await Deno.mkdir(testRoot, { recursive: true });

  const base = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const top = join(base, 'acme');
  const project = join(top, 'services', 'api');

  try {
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(join(project, 'compose.yaml'), compose);
    await git(top, 'init', '--quiet', '--initial-branch=trunk');
    await git(top, 'add', '.');
    await git(top, ...identity, 'commit', '--quiet', '-m', 'init');
    await git(base, 'clone', '--quiet', top, join(base, 'acme-old'));

    await git(
      join(base, 'acme-old'),
      'worktree',
      'add',
      '--quiet',
      '-b',
      'fix',
      join(base, 'acme-workspaces', 'fix'),
    );

    await run(base, project);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
}

function ace(project: string, ...args: string[]) {
  return runAce({ args, cwd: project, runner: createProcessRunner() });
}

Deno.test(
  'ace plan init says what it means for the workspaces after the notes of the project',
  () =>
    withSharedFolder(async (base, project) => {
      const { code, stdout } = await ace(project, 'plan', 'init');
      const lines = stdout.trimEnd().split('\n');

      assertEquals(code, 0);

      assertEquals(lines.slice(lines.indexOf('Notes:')), [
        'Notes:',
        '  - Commit compose.yaml before ace up -w <name>: a new workspace is a worktree of the commit you are on and holds only what is committed. Commit ace.yaml too, so each branch carries its own.',
        `  - This project is in services/api of the repository at ${base}/acme. Its workspaces will be worktrees of the whole repository in ${base}/acme-workspaces.`,
        `  - Another checkout of this project (${base}/acme-old/services/api) uses the workspaces folder ${base}/acme-workspaces. Give this checkout its own with git config ace.workspacesRoot ../acme-own-workspaces, or, where it is in no Git repository, with workspaces.root in its ace.yaml.`,
      ]);
    }),
);

Deno.test('ace init --json carries the workspace notes in the plan it wrote', () =>
  withSharedFolder(async (base, project) => {
    const { code, stdout } = await ace(project, 'init', '--json');
    const result = envelope(stdout);

    assertEquals(code, 0);
    assertEquals(result.operation, 'Projects.Init');

    assertEquals((result.result.data as { notes: unknown[] }).notes, [
      { id: 'init_commit_needed', files: ['compose.yaml'] },
      {
        id: 'init_project_below_top',
        projectPath: 'services/api',
        top: `${base}/acme`,
        folder: `${base}/acme-workspaces`,
      },
      {
        id: 'init_workspaces_folder_shared',
        checkout: `${base}/acme-old/services/api`,
        folder: `${base}/acme-workspaces`,
        suggested: '../acme-own-workspaces',
      },
    ]);
  }),
);

// A read that is refused must leave no ace.yaml behind, so nothing is read after the write.
Deno.test('ace init reads for the workspace notes before it writes ace.yaml', () =>
  withSharedFolder(async (_base, project) => {
    const { code, stderr } = await ace(project, 'init', '--json');

    const steps = stderr
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { operation: string; event: string })
      .filter(({ operation }) => /^(Projects\.Init|Workspaces\.ListInitNotes)$/.test(operation))
      .map(({ operation, event }) => `${operation} ${event}`);

    assertEquals(code, 0);

    assertEquals(steps, [
      'Workspaces.ListInitNotes started',
      'Workspaces.ListInitNotes completed',
      'Projects.Init started',
      'Projects.Init completed',
    ]);
  }),
);
