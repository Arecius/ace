import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  composeText,
  createProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

type Answer = {
  success: boolean;
  errors: { id: string }[];
  data: { project: Record<string, unknown> };
};

const answer = (stdout: string) => envelope(stdout).result as Answer;

const run = (cwd: string, args: string[]) =>
  runAce({ args, cwd, runner: withRealGit(fakeStack().runner) });

const ace = (cwd: string, ...args: string[]) => run(cwd, [...args, '--json']);

const exists = (path: string) =>
  Deno.lstat(path).then(
    () => true,
    () => false,
  );

const manifest = (extra: string[] = []) =>
  manifestText(extra).replace('project: { id: shop }', 'project: { id: api }');

const directoryMode = 'workspaces: { mode: directory }';

// A repository `acme` committed on `main`, with the project `api` in `at`.
async function repository(name: string, at: string[], extra: string[] = []) {
  const { base } = await createProject(`old-folder-${name}`);
  const top = join(base, 'acme');
  const project = join(top, ...at);

  await Deno.remove(join(base, 'shop'), { recursive: true });
  await Deno.mkdir(project, { recursive: true });
  await Deno.writeTextFile(join(project, 'ace.yaml'), manifest(extra));
  await Deno.writeTextFile(join(project, 'compose.yaml'), composeText);
  await git(top, 'init', '-q', '-b', 'main');
  await git(top, 'add', '.');
  await git(top, 'commit', '-q', '-m', 'init');

  return { base, top, project, old: join(project, '..', 'api-workspaces') };
}

// The folder workspaces a project had before it used worktrees: made as `mode: directory` makes
// them, then the mode is dropped. Their ace.yaml is a link to the project's.
async function madeBefore(project: string, names: string[], extra: string[] = []) {
  await Deno.writeTextFile(join(project, 'ace.yaml'), manifest([directoryMode]));

  for (const name of names) {
    const created = await ace(project, 'workspace', 'create', name);

    assertEquals(created.code, 0, created.stdout);
  }

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifest(extra));
}

async function found(cwd: string) {
  const doctor = await ace(cwd, 'doctor');

  assertEquals(doctor.code, 0, doctor.stdout);

  return answer(doctor.stdout).data.project.oldWorkspaces;
}

const said = async (cwd: string) =>
  (await run(cwd, ['doctor'])).stdout.split('\n').filter((line) => line.includes('from before'));

Deno.test('doctor names the folder workspaces left from before worktrees', async () => {
  const { project, old } = await repository('two', ['services', 'api']);

  await madeBefore(project, ['two', 'one']);
  await Deno.mkdir(join(old, 'notes'));
  await Deno.writeTextFile(join(old, 'notes', 'todo.txt'), 'mine');
  await Deno.mkdir(join(old, 'web', '.ace'), { recursive: true });

  await Deno.writeTextFile(
    join(old, 'web', '.ace', 'workspace.json'),
    JSON.stringify({ schemaVersion: 1, project: 'web', workspace: 'web', primaryRoot: project }),
  );

  assertEquals(await found(project), {
    id: 'workspaces_old_folder',
    folder: old,
    workspaces: ['one', 'two'],
  });

  assertEquals(await said(project), [
    `Folder workspaces from before this project used worktrees are in ${old}: one, two. Ace no longer lists them from here. Run ace from inside one to use it, or to remove it: ace down there, then delete its folder.`,
  ]);

  assertEquals(await exists(join(old, 'one', '.ace', 'workspace.json')), true);
});

Deno.test('an old folder workspace is used and taken down from inside, not removed', async () => {
  const { project, old } = await repository('inside', ['services', 'api']);
  const folder = join(old, 'one');

  await madeBefore(project, ['one']);

  const up = await ace(folder, 'up');

  assertEquals(up.code, 0, up.stdout);

  const removed = await ace(folder, 'workspace', 'remove', 'one', '--yes');

  assertEquals(removed.code, 3, removed.stdout);
  assertEquals(answer(removed.stdout).errors, [{ id: 'workspace_not_found' }]);

  const down = await ace(folder, 'down');

  assertEquals(down.code, 0, down.stdout);
  await Deno.remove(folder, { recursive: true });
  assertEquals(await found(project), undefined);
});

Deno.test('doctor says nothing when the old folder holds no workspace', async () => {
  const { project, old } = await repository('none', ['services', 'api']);

  assertEquals(await found(project), undefined);

  await Deno.mkdir(join(old, 'notes'), { recursive: true });

  assertEquals(await found(project), undefined);
  assertEquals(await said(project), []);
});

Deno.test('doctor says nothing at the top, where those folders are still listed', async () => {
  const { project } = await repository('top', []);

  await madeBefore(project, ['one']);

  assertEquals(await found(project), undefined);
  assertEquals(await said(project), []);
});

Deno.test('doctor says nothing of the folder workspaces of `mode: directory`', async () => {
  const { project, old } = await repository('mode', ['services', 'api'], [directoryMode]);

  assertEquals((await ace(project, 'workspace', 'create', 'one')).code, 0);
  assertEquals(await exists(join(old, 'one', '.ace', 'workspace.json')), true);
  assertEquals(await found(project), undefined);
  assertEquals(await said(project), []);
});

Deno.test('doctor says nothing when `workspaces.root` is the old folder', async () => {
  const { project } = await repository('root', ['services', 'api']);

  await madeBefore(project, ['one'], ['workspaces: { root: ../api-workspaces }']);

  assertEquals(await found(project), undefined);
});
