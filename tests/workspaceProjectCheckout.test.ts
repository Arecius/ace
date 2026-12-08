import { assertEquals } from '@std/assert';
import { dirname, join } from '@std/path';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  git,
  listTree,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

type Answer = {
  success: boolean;
  errors: { id: string }[];
  details?: Record<string, unknown>;
  data: Record<string, unknown>;
};

const answer = (stdout: string) => envelope(stdout).result as Answer;

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

const ace = (cwd: string, ...args: string[]) =>
  runAce({ args: [...args, '--json'], cwd, runner: withRealGit(fakeStack().runner) });

const create = (cwd: string, ...flags: string[]) =>
  ace(cwd, 'workspace', 'create', 'feature', ...flags);

const remove = (cwd: string) => ace(cwd, 'workspace', 'remove', 'feature', '--yes');

// The project of the least ace.yaml: no `repositories` and no `workspaces` unless `extra` has one.
async function plainProject(
  name: string,
  extra: string[] = [],
): Promise<{ base: string; project: string; workspace: string }> {
  const { base, project } = await createProject(name);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText(extra));

  return { base, project, workspace: join(base, 'shop-workspaces', 'feature') };
}

async function commitAll(project: string): Promise<void> {
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');
}

async function names(folder: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(folder))).map(({ name }) => name).sort();
}

Deno.test(
  'a project in Git that declares no repository gets a worktree, removed when untouched',
  async () => {
    const { project, workspace } = await plainProject('checkout-worktree');

    await commitAll(project);
    await git(project, 'switch', '-q', '-c', 'side');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'ahead of main');

    const created = await create(project);

    assertEquals(created.code, 0, created.stdout);
    assertEquals(await names(workspace), ['.ace', '.git', 'ace.yaml', 'compose.yaml']);
    assertEquals((await Deno.lstat(join(workspace, '.git'))).isFile, true);
    assertEquals(await git(workspace, 'branch', '--show-current'), 'ace/feature');
    assertEquals(
      await git(workspace, 'rev-parse', 'HEAD'),
      await git(project, 'rev-parse', 'side'),
    );

    assertEquals(await git(workspace, 'status', '--porcelain'), '');

    // The main checkout's definition moves on; the workspace's is its own checkout's.
    for (const file of ['ace.yaml', 'compose.yaml']) {
      await Deno.writeTextFile(join(project, file), '\n# changed later\n', { append: true });
    }

    const removed = await remove(project);

    assertEquals(removed.code, 0, removed.stdout);
    assertEquals(answer(removed.stdout).data.worktrees, [workspace]);
    assertEquals(answer(removed.stdout).data.branchesLeft, [
      { repository: 'project', branch: 'ace/feature' },
    ]);

    assertEquals(await exists(workspace), false);
    assertEquals((await git(project, 'worktree', 'list')).split('\n').length, 1);
  },
);

Deno.test('a file added to the worktree of such a project is kept and listed alone', async () => {
  const { project, workspace } = await plainProject('checkout-dirty');

  await commitAll(project);
  assertEquals((await create(project)).code, 0);
  await Deno.writeTextFile(join(workspace, 'notes.txt'), 'mine');

  const refused = await remove(project);

  assertEquals(refused.code, 3);
  assertEquals(answer(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
  assertEquals(answer(refused.stdout).details?.stderr, '?? notes.txt');
  assertEquals(await Deno.readTextFile(join(workspace, 'notes.txt')), 'mine');
});

Deno.test('--branch names the project checkout as `project`', async () => {
  const { project, workspace } = await plainProject('checkout-branch');

  await commitAll(project);

  const created = await create(project, '--branch', 'project:fix');

  assertEquals(created.code, 0, created.stdout);
  assertEquals(await git(workspace, 'branch', '--show-current'), 'fix');
});

Deno.test('outside Git a named workspace is refused before anything is written', async () => {
  for (const extra of [[], ['workspaces: { mode: worktree }']]) {
    const { base, project } = await plainProject('checkout-nogit', extra);
    const before = await listTree(base);

    for (const args of [
      ['workspace', 'create', 'feature'],
      ['up', '-w', 'feature'],
    ]) {
      const refused = await ace(project, ...args);

      assertEquals(refused.code, 3, refused.stdout);
      assertEquals(answer(refused.stdout).errors, [{ id: 'workspace_git_required' }]);
    }

    assertEquals(await listTree(base), before);
  }
});

Deno.test(
  '`mode: directory` still gives a folder with the definition files, in Git too',
  async () => {
    const { project, workspace } = await plainProject('checkout-directory', [
      'workspaces: { mode: directory }',
    ]);

    await commitAll(project);

    const created = await create(project);

    assertEquals(created.code, 0, created.stdout);
    assertEquals(await names(workspace), ['.ace', 'ace.yaml', 'compose.yaml']);
    assertEquals(await git(project, 'branch', '--format=%(refname:short)'), 'main');
  },
);

Deno.test(
  'a Compose file the commit does not hold is refused before anything is written',
  async () => {
    const { base, project } = await plainProject('checkout-uncommitted');

    await git(project, 'init', '-q', '-b', 'main');

    // No commit at all, then a commit without the Compose file.
    for (const commit of [false, true]) {
      if (commit) {
        await git(project, 'add', 'ace.yaml');
        await git(project, 'commit', '-q', '-m', 'without compose');
      }

      const before = await listTree(join(base, 'shop'));
      const refused = await create(project);

      assertEquals(refused.code, 3, refused.stdout);
      assertEquals(answer(refused.stdout).errors, [{ id: 'workspace_commit_required' }]);
      assertEquals(answer(refused.stdout).details?.stderr, 'compose.yaml');
      assertEquals(await listTree(join(base, 'shop')), before);
      assertEquals(await exists(join(base, 'shop-workspaces')), false);
    }
  },
);

Deno.test('a project below the top of its repository keeps the folder workspace', async () => {
  const { base, project, workspace } = await plainProject('checkout-below');

  await commitAll(base);

  const created = await create(project);

  assertEquals(created.code, 0, created.stdout);
  assertEquals(await names(workspace), ['.ace', 'ace.yaml', 'compose.yaml']);
});

Deno.test('a worktree reads the main ace.yaml when none is committed, and is removed', async () => {
  const { project, workspace } = await plainProject('checkout-untracked-manifest');

  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', 'compose.yaml');
  await git(project, 'commit', '-q', '-m', 'compose only');

  const created = await create(project);

  assertEquals(created.code, 0, created.stdout);
  assertEquals(await names(workspace), ['.ace', '.git', 'compose.yaml']);

  const removed = await remove(project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(workspace), false);
});

Deno.test('a workspace created from inside such a worktree is a worktree too', async () => {
  const { base, project, workspace } = await plainProject('checkout-inside');

  await commitAll(project);
  assertEquals((await create(project)).code, 0);

  const second = await ace(workspace, 'workspace', 'create', 'other');
  const other = join(base, 'shop-workspaces', 'other');

  assertEquals(second.code, 0, second.stdout);
  assertEquals((await Deno.lstat(join(other, '.git'))).isFile, true);
  assertEquals(await git(other, 'branch', '--show-current'), 'ace/other');
});

Deno.test('a folder workspace made before is still one, and is removed as a folder', async () => {
  const { project, workspace } = await plainProject('checkout-old-folder', [
    'workspaces: { mode: directory }',
  ]);

  await commitAll(project);
  assertEquals((await create(project)).code, 0);

  // The ace.yaml such a workspace was made from says nothing about workspaces.
  for (const folder of [project, workspace]) {
    await Deno.writeTextFile(join(folder, 'ace.yaml'), manifestText());
  }

  const removed = await remove(project);

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(answer(removed.stdout).data.worktrees, []);
  assertEquals(answer(removed.stdout).data.branchesLeft, []);
  assertEquals(await exists(workspace), false);
});

// `ace up` on a stack whose `web` bind-mounts the given folder.
const upBinding = (cwd: string, folder: string, ...flags: string[]) =>
  runAce({
    args: ['up', ...flags, '--json'],
    cwd,
    runner: withRealGit(fakeStack({ binds: { web: [folder] } }).runner),
  });

Deno.test('plain ace up accepts a bind mount of a project that is its own checkout', async () => {
  const { project } = await plainProject('checkout-default-bind');

  await commitAll(project);

  const up = await upBinding(project, project);

  assertEquals(up.code, 0, up.stdout);
});

Deno.test('a bind mount stays refused outside Git and with folder workspaces', async () => {
  for (const [extra, inGit] of [
    [[], false],
    [['workspaces: { mode: directory }'], true],
  ] as const) {
    const { project } = await plainProject('checkout-default-refused', [...extra]);

    if (inGit) {
      await commitAll(project);
    }

    const refused = await upBinding(project, project);

    assertEquals(answer(refused.stdout).errors, [{ id: 'directory_bind_unsupported' }]);
  }
});

// A committed project whose Compose environment files are `.env` and `stack.env`, with `ignored`
// in its .gitignore and each file holding its own name.
async function environmentProject(name: string, ignored: string[]) {
  const created = await plainProject(name);

  await Deno.writeTextFile(
    join(created.project, 'ace.yaml'),
    manifestText().replace('files: [compose.yaml]', '$&, environmentFiles: [stack.env]'),
  );

  await Deno.writeTextFile(join(created.project, '.gitignore'), `${ignored.join('\n')}\n`);

  for (const file of ['.env', 'stack.env']) {
    await Deno.writeTextFile(join(created.project, file), `FILE=${file}\n`);
  }

  await git(created.project, 'init', '-q', '-b', 'main');
  await git(created.project, 'add', 'ace.yaml', 'compose.yaml', '.gitignore');
  await git(created.project, 'commit', '-q', '-m', 'init');

  return created;
}

Deno.test('the worktree gets the environment files Git does not hold', async () => {
  const { project, workspace } = await environmentProject('checkout-env', ['.env', 'stack.env']);
  const created = await create(project);

  assertEquals(created.code, 0, created.stdout);
  assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'FILE=.env\n');
  assertEquals(await Deno.readTextFile(join(workspace, 'stack.env')), 'FILE=stack.env\n');
});

Deno.test(
  'an environment file Git holds comes from the commit, not from the main folder',
  async () => {
    const { project, workspace } = await environmentProject('checkout-env-tracked', ['.env']);

    await git(project, 'add', 'stack.env');
    await git(project, 'commit', '-q', '-m', 'stack.env');
    await Deno.writeTextFile(join(project, 'stack.env'), 'FILE=edited\n');

    const created = await create(project);

    assertEquals(created.code, 0, created.stdout);
    assertEquals(await Deno.readTextFile(join(workspace, 'stack.env')), 'FILE=stack.env\n');
    assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'FILE=.env\n');
  },
);

Deno.test(
  'ignored environment copies are no unsaved work, also after the main ones change',
  async () => {
    const { project, workspace } = await environmentProject('checkout-env-remove', [
      '.env',
      'stack.env',
    ]);

    assertEquals((await create(project)).code, 0);
    assertEquals(await names(workspace), [
      '.ace',
      '.env',
      '.git',
      '.gitignore',
      'ace.yaml',
      'compose.yaml',
      'stack.env',
    ]);

    await Deno.writeTextFile(join(project, '.env'), 'FILE=changed\n');

    const removed = await remove(project);

    assertEquals(removed.code, 0, removed.stdout);
    assertEquals(await exists(workspace), false);
  },
);

Deno.test('an environment copy Git does not ignore is listed as unsaved work', async () => {
  const { project, workspace } = await environmentProject('checkout-env-unignored', ['stack.env']);

  assertEquals((await create(project)).code, 0);

  const refused = await remove(project);

  assertEquals(answer(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
  assertEquals(answer(refused.stdout).details?.stderr, '?? .env');
  assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'FILE=.env\n');
});

Deno.test('the commit refusal names Compose files only, never an environment file', async () => {
  const { project } = await environmentProject('checkout-env-nocommit', ['.env', 'stack.env']);

  await git(project, 'rm', '-q', '--cached', 'compose.yaml');
  await git(project, 'commit', '-q', '-m', 'without compose');

  const refused = await create(project);

  assertEquals(answer(refused.stdout).errors, [{ id: 'workspace_commit_required' }]);
  assertEquals(answer(refused.stdout).details?.stderr, 'compose.yaml');
});

// A committed project whose Compose file is `compose`, with every file of `files` ignored by Git
// and holding its own name.
async function envFileProject(input: {
  name: string;
  compose: string[];
  files: string[];
  profiles?: string;
}) {
  const created = await plainProject(input.name);
  const { project } = created;

  if (input.profiles) {
    await Deno.writeTextFile(
      join(project, 'ace.yaml'),
      manifestText().replace('files: [compose.yaml]', `$&, profiles: [${input.profiles}]`),
    );
  }

  await Deno.writeTextFile(join(project, 'compose.yaml'), `${input.compose.join('\n')}\n`);
  await Deno.writeTextFile(join(project, '.gitignore'), '*.env\n.env*\n');
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');

  for (const file of input.files) {
    await Deno.mkdir(dirname(join(project, file)), { recursive: true });
    await Deno.writeTextFile(join(project, file), `FILE=${file}\n`);
  }

  return created;
}

Deno.test('ace up -w gives the workspace the env_file of a service Git ignores', async () => {
  const { project, workspace } = await envFileProject({
    name: 'checkout-envfile-up',
    compose: ['services:', '  web:', '    image: nginx', '    env_file: .env.web'],
    files: ['.env.web'],
  });

  const up = await ace(project, 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await Deno.readTextFile(join(workspace, '.env.web')), 'FILE=.env.web\n');
});

Deno.test('the env files of every started service are copied, and no others', async () => {
  const { base, project, workspace } = await envFileProject({
    name: 'checkout-envfile-forms',
    profiles: 'jobs',
    compose: [
      'services:',
      '  web:',
      '    image: nginx',
      '    env_file: [./config/web.env, { path: absent.env, required: false }, ../outside.env]',
      '  worker:',
      '    image: nginx',
      '    profiles: [jobs]',
      '    env_file: { path: worker.env }',
      '  debug:',
      '    image: nginx',
      '    profiles: [debug]',
      '    env_file: debug.env',
    ],
    files: ['config/web.env', 'worker.env', 'debug.env', '../outside.env'],
  });

  const created = await create(project);

  assertEquals(created.code, 0, created.stdout);
  assertEquals(await names(workspace), [
    '.ace',
    '.git',
    '.gitignore',
    'ace.yaml',
    'compose.yaml',
    'config',
    'worker.env',
  ]);

  assertEquals(await names(join(workspace, 'config')), ['web.env']);
  assertEquals(await exists(join(base, 'shop-workspaces', 'outside.env')), false);
  assertEquals((await remove(project)).code, 0);
});
