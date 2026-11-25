import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fake-docker.ts';
import {
  createRepositoryProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derived-project.ts';

type Refusal = {
  success: boolean;
  errors: { id: string; [parameter: string]: unknown }[];
  details?: { stderr: string };
};

const refusal = (stdout: string) => envelope(stdout).result as Refusal;

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

const runner = () => withRealGit(fakeStack().runner);

const remove = (cwd: string) =>
  runAce({
    args: ['workspace', 'remove', 'feature', '--yes', '--delete-data', '--json'],
    cwd,
    runner: runner(),
  });

// A project with two tracked files whose workspace has Ace's copy of `.env` in it: the shape in
// which `git status` lists tracked changes first and `?? .env` last.
async function envWorkspace(name: string) {
  const { base, project } = await createRepositoryProject(name);

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText([
      'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: .env.example, destination: .env, workspaceSource: primary }] } }',
    ]).replace('repositories: { app: { path: ., baseRef: main } }\n', ''),
  );

  await Deno.writeTextFile(join(project, '.env.example'), 'KEY=value\n');
  await Deno.writeTextFile(join(project, 'index.txt'), 'one\n');
  await Deno.writeTextFile(join(project, 'other.txt'), 'two\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'files');

  const created = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: runner(),
  });

  assertEquals(created.code, 0, created.stdout);

  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'KEY=value\n');

  return { project, workspace };
}

async function assertRefused(project: string, workspace: string, stderr: string) {
  const refused = await remove(project);

  assertEquals(refused.code, 3, refused.stdout);
  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
  assertEquals(refusal(refused.stdout).details?.stderr, stderr);
  assertEquals(await exists(join(workspace, '.git')), true);
  assertEquals(await exists(join(workspace, '.env')), true);
}

Deno.test('a modified tracked file listed before the copied .env refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-modified');

  await Deno.writeTextFile(join(workspace, 'index.txt'), 'changed\n');

  await assertRefused(project, workspace, ' M index.txt');
  assertEquals(await Deno.readTextFile(join(workspace, 'index.txt')), 'changed\n');
});

Deno.test('a staged change alone refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-staged');

  await Deno.writeTextFile(join(workspace, 'index.txt'), 'staged\n');
  await git(workspace, 'add', 'index.txt');

  await assertRefused(project, workspace, 'M  index.txt');
});

Deno.test('a deleted tracked file refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-deleted');

  await Deno.remove(join(workspace, 'index.txt'));

  await assertRefused(project, workspace, ' D index.txt');
});

Deno.test('a renamed file refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-renamed');

  await git(workspace, 'mv', 'index.txt', 'moved.txt');

  await assertRefused(project, workspace, 'R  moved.txt');
});

Deno.test('a conflicted file refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-conflict');

  await Deno.writeTextFile(join(workspace, 'index.txt'), 'workspace side\n');
  await git(workspace, 'commit', '-q', '-am', 'workspace');
  await git(workspace, 'branch', 'side', 'HEAD~1');
  await git(workspace, 'checkout', '-q', 'side');
  await Deno.writeTextFile(join(workspace, 'index.txt'), 'other side\n');
  await git(workspace, 'commit', '-q', '-am', 'side').catch(() => undefined);
  await git(workspace, 'merge', 'ace/feature').catch(() => undefined);

  const refused = await remove(project);

  assertEquals(refused.code, 3, refused.stdout);
  assertEquals(
    refusal(refused.stdout).details?.stderr.split('\n').includes('UU index.txt'),
    true,
    refused.stdout,
  );

  assertEquals(await exists(join(workspace, '.git')), true);
});

Deno.test('an untracked file with spaces in its name refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-spaces');

  await Deno.writeTextFile(join(workspace, 'my notes.txt'), 'x');

  await assertRefused(project, workspace, '?? my notes.txt');
});

Deno.test('an untracked file that Ace did not copy refuses the removal', async () => {
  const { project, workspace } = await envWorkspace('remove-status-untracked');

  await Deno.writeTextFile(join(workspace, 'notes.txt'), 'x');

  await assertRefused(project, workspace, '?? notes.txt');
});

Deno.test('another file named like the copy but elsewhere is not ignored', async () => {
  const { project, workspace } = await envWorkspace('remove-status-nested');

  await Deno.mkdir(join(workspace, 'sub'));
  await Deno.writeTextFile(join(workspace, 'sub', '.env'), 'x');

  await assertRefused(project, workspace, '?? sub/.env');
});

Deno.test('only the copied .env present: the removal goes through', async () => {
  const { project, workspace } = await envWorkspace('remove-status-clean');

  const removed = await remove(project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
});
