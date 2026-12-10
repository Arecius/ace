import { assertEquals } from '@std/assert';
import { dirname, join } from '@std/path';
import { runWithTrace } from '@/core/trace.ts';
import { createGit } from '@/git/git.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { PlanInit } from '@/projects/operations/planInit.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { ListInitNotes } from '@/workspaces/operations/listInitNotes.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

const git = createGit({ runner: createProcessRunner(), signal: new AbortController().signal });

const compose = `services:
  web:
    image: nginx:1.27-alpine
volumes:
  data:
`;

const identity = ['-c', 'user.name=acme', '-c', 'user.email=acme@example.com'];

async function gitIn(cwd: string, ...args: string[]): Promise<void> {
  const { success, stderr } = await new Deno.Command('git', {
    args,
    cwd,
    stderr: 'piped',
  }).output();

  if (!success) {
    throw new Error(new TextDecoder().decode(stderr));
  }
}

async function withFolder(run: (root: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));

  try {
    await run(join(root, 'shop'));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// A repository `acme` with the project in `services/api`.
async function belowTop(base: string) {
  const top = join(base, 'acme');
  const project = join(top, 'services', 'api');

  await Deno.mkdir(project, { recursive: true });
  await Deno.writeTextFile(join(project, 'compose.yaml'), compose);
  await gitIn(top, 'init', '--quiet', '--initial-branch=trunk');

  const note = {
    id: 'init_project_below_top',
    projectPath: join('services', 'api'),
    top,
    folder: join(base, 'acme-workspaces'),
  };

  return { top, project, note };
}

// The notes on the ace.yaml `Projects.Init.Plan` drafts in the folder.
async function notesOf(project: string) {
  const { manifest } = await PlanInit.execute({ git, directory: project });

  return ListInitNotes.execute({ manifest, projectRoot: project });
}

Deno.test('Workspaces.ListInitNotes says where the workspaces of a project below the top go', () =>
  withFolder(async (root) => {
    const { project, note } = await belowTop(dirname(root));
    const { manifest } = await PlanInit.execute({ git, directory: project });
    const { trace, events } = tracing();

    assertEquals(
      await runWithTrace(trace, () => ListInitNotes.execute({ manifest, projectRoot: project })),
      [note],
    );

    assertEquals(
      [events[0], events.at(-1)],
      ['Workspaces.ListInitNotes started', 'Workspaces.ListInitNotes completed'],
    );
  }),
);

Deno.test('Workspaces.ListInitNotes suggests a folder of its own from the top', () =>
  withFolder(async (root) => {
    const base = dirname(root);
    const { top, project, note } = await belowTop(base);
    const other = join(base, 'acme-old');

    // Another clone given this checkout's workspaces folder, with a workspace in it.
    await gitIn(top, 'add', '.');
    await gitIn(top, ...identity, 'commit', '--quiet', '-m', 'init');
    await gitIn(base, 'clone', '--quiet', top, other);
    await gitIn(other, 'worktree', 'add', '--quiet', '-b', 'fix', join(note.folder, 'fix'));

    assertEquals(await notesOf(project), [
      note,
      {
        id: 'init_workspaces_folder_shared',
        checkout: join(other, 'services', 'api'),
        folder: note.folder,
        suggested: '../acme-own-workspaces',
      },
    ]);
  }),
);

Deno.test(
  'Workspaces.ListInitNotes says nothing at the top or for a text that is no ace.yaml',
  () =>
    withFolder(async (root) => {
      await Deno.mkdir(root);
      await Deno.writeTextFile(join(root, 'compose.yaml'), compose);
      await gitIn(root, 'init', '--quiet', '--initial-branch=trunk');

      assertEquals(await notesOf(root), []);
      assertEquals(await ListInitNotes.execute({ manifest: 'project: [', projectRoot: root }), []);
    }),
);
