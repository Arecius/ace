import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  createMultiRepositoryProject,
  createNestedRepositoryProject,
  createProject,
  createRepositoryProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';
import { resultOf } from './helpers/result.ts';

type Refusal = {
  success: boolean;
  errors: { id: string; [parameter: string]: unknown }[];
  details?: Record<string, unknown>;
};

const refusal = (stdout: string) => envelope(stdout).result as Refusal;

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

const runner = () => withRealGit(fakeStack().runner);

const create = (name: string, cwd: string) =>
  runAce({ args: ['workspace', 'create', name, '--json'], cwd, runner: runner() });

const remove = (name: string, cwd: string, ...flags: string[]) =>
  runAce({
    args: ['workspace', 'remove', name, '--yes', '--json', ...flags],
    cwd,
    runner: runner(),
  });

Deno.test(
  'remove keeps a file the user put in the workspace folder next to the worktrees',
  async () => {
    const { base, project } = await createNestedRepositoryProject('remove-stray');
    const workspace = join(base, 'shop-workspaces', 'feature');

    assertEquals((await create('feature', project)).code, 0);
    await Deno.writeTextFile(join(workspace, 'notes.txt'), 'precious');

    const refused = await remove('feature', project);

    assertEquals(refused.code, 3);
    assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
    assertEquals(refusal(refused.stdout).details?.stderr, 'notes.txt');
    assertEquals(await Deno.readTextFile(join(workspace, 'notes.txt')), 'precious');
    assertEquals(await exists(join(workspace, 'app', '.git')), true);

    const discarded = await remove('feature', project, '--discard-source');

    assertEquals(discarded.code, 0, discarded.stdout);
    assertEquals(await exists(workspace), false);
  },
);

Deno.test('remove deletes the definition files Ace gave but keeps one put in place', async () => {
  const { base, project } = await createNestedRepositoryProject('remove-copies');
  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals((await create('feature', project)).code, 0);
  assertEquals(await exists(join(workspace, 'compose.yaml')), true);

  // A file of the user's own in place of the link; writing through the link would edit the
  // project's.
  await Deno.remove(join(workspace, 'compose.yaml'));
  await Deno.writeTextFile(join(workspace, 'compose.yaml'), 'services: {}\n');

  const refused = await remove('feature', project);

  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
  assertEquals(refusal(refused.stdout).details?.stderr, 'compose.yaml');

  // Refused before anything was removed: the worktree is still there.
  assertEquals(await exists(join(workspace, 'app', '.git')), true);

  await Deno.copyFile(join(project, 'compose.yaml'), join(workspace, 'compose.yaml'));

  const removed = await remove('feature', project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
});

Deno.test('remove of a project without repositories removes its copied definition', async () => {
  const { base, project } = await createProject('remove-plain');
  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals((await create('feature', project)).code, 0);
  await Deno.writeTextFile(join(workspace, 'mine.txt'), 'x');

  assertEquals(refusal((await remove('feature', project)).stdout).details?.stderr, 'mine.txt');
  await Deno.remove(join(workspace, 'mine.txt'));

  const removed = await remove('feature', project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
});

Deno.test('remove of a multi-repository workspace needs nothing extra', async () => {
  const { base, project } = await createMultiRepositoryProject('remove-multi');
  const workspace = join(base, 'multi-fixture-workspaces', 'feature');

  assertEquals((await create('feature', project)).code, 0);
  await Deno.writeTextFile(join(workspace, 'frontend', 'draft.txt'), 'x');

  const refused = await remove('feature', project);

  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
  assertEquals(refusal(refused.stdout).details?.stderr, '?? frontend/draft.txt');

  await Deno.remove(join(workspace, 'frontend', 'draft.txt'));

  const removed = await remove('feature', project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
  assertEquals(
    await git(join(base, 'frontend'), 'worktree', 'list', '--porcelain').then((o) =>
      o.includes('feature'),
    ),
    false,
  );
});

Deno.test('an ignored file inside a worktree does not block the removal', async () => {
  const { base, project } = await createRepositoryProject('remove-ignored');
  const workspace = join(base, 'shop-workspaces', 'feature');

  await Deno.writeTextFile(join(project, '.gitignore'), 'secret.local\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'ignore');

  assertEquals((await create('feature', project)).code, 0);
  await Deno.writeTextFile(join(workspace, 'secret.local'), 'x');

  const removed = await remove('feature', project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
});

Deno.test('a copied environment file does not make the workspace dirty', async () => {
  const { base, project } = await createRepositoryProject('remove-envfile');
  const workspace = join(base, 'shop-workspaces', 'feature');

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText([
      'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: .env.example, destination: .env, workspaceSource: primary }] } }',
    ]).replace('repositories: { app: { path: ., baseRef: main } }\n', ''),
  );

  await Deno.writeTextFile(join(project, '.env.example'), 'A=1\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'env');

  assertEquals((await create('feature', project)).code, 0);
  assertEquals(await exists(join(workspace, '.env')), true);

  const removed = await remove('feature', project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);

  // Another untracked file next to it still counts.
  assertEquals((await create('other', project)).code, 0);
  await Deno.writeTextFile(join(base, 'shop-workspaces', 'other', 'notes.txt'), 'x');

  assertEquals(refusal((await remove('other', project)).stdout).details?.stderr, '?? notes.txt');
});

Deno.test('a workspace folder that is the project itself is never removed', async () => {
  const { base, project } = await createProject('remove-root', ['workspaces: { root: .. }']);

  // A marker in the project folder naming the project itself as a workspace called `shop`.
  await Deno.mkdir(join(project, '.ace'));
  await Deno.writeTextFile(
    join(project, '.ace', 'workspace.json'),
    JSON.stringify({ schemaVersion: 1, project: 'shop', workspace: 'shop', primaryRoot: project }),
  );

  const refused = await remove('shop', project);

  assertEquals(refused.code, 2);
  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_root_invalid' }]);
  assertEquals(await exists(join(project, 'ace.yaml')), true);
  assertEquals(await exists(base), true);
});

Deno.test('a failed Docker removal keeps the folder and a retry finishes it', async () => {
  const { base, project } = await createProject('remove-retry');
  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals((await create('feature', project)).code, 0);

  const named = await resultOf(() =>
    composeProjectName({
      project: 'shop',
      workspace: 'feature',
      folder: workspace,
    }),
  );

  const name = named.success ? named.data : '';
  const objects = { [`network:${name}_default`]: { 'com.docker.compose.project': name } };

  const failing = fakeStack({
    objects,
    failDocker: { verb: 'network rm', exitCode: 1, stderr: 'error while removing network: in use' },
  });

  const refused = await runAce({
    args: ['workspace', 'remove', 'feature', '--yes', '--json'],
    cwd: project,
    runner: withRealGit(failing.runner),
  });

  assertEquals(refused.code, 4);
  assertEquals(refusal(refused.stdout), {
    success: false,
    errors: [{ id: 'docker_remove_failed' }],
    details: {
      stderr: 'error while removing network: in use',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    },
  });

  assertEquals(await exists(join(workspace, '.ace', 'workspace.json')), true);

  const text = await runAce({
    args: ['workspace', 'remove', 'feature', '--yes'],
    cwd: project,
    runner: withRealGit(failing.runner),
  });

  assert(text.stdout.includes('Docker could not remove an object of the workspace'), text.stdout);

  const retried = await runAce({
    args: ['workspace', 'remove', 'feature', '--yes', '--json'],
    cwd: project,
    runner: withRealGit(fakeStack({ objects }).runner),
  });

  assertEquals(retried.code, 0, retried.stdout);
  assertEquals(await exists(workspace), false);
});

Deno.test(
  'a file that appears while the worktrees are being removed keeps the folder',
  async () => {
    const { base, project } = await createNestedRepositoryProject('remove-late');
    const workspace = join(base, 'shop-workspaces', 'feature');
    const real = runner();

    assertEquals((await create('feature', project)).code, 0);

    const racing = {
      run: async (request: Parameters<typeof real.run>[0]) => {
        if (request.executable === 'git' && request.argv.includes('remove')) {
          await Deno.writeTextFile(join(workspace, 'late.txt'), 'appeared');
        }

        return real.run(request);
      },
    };

    const { code, stdout } = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--json'],
      cwd: project,
      runner: racing,
    });

    assertEquals(code, 3);
    assertEquals(refusal(stdout).errors, [{ id: 'workspace_dirty' }]);
    assertEquals(refusal(stdout).details?.stderr, 'late.txt');
    assertEquals(await Deno.readTextFile(join(workspace, 'late.txt')), 'appeared');
  },
);
