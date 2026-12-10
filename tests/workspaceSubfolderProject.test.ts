import { assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import { Resolve } from '@/workspaces/operations/resolve.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  composeText,
  createProject,
  envelope,
  git,
  listTree,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';
import { resultOf } from './helpers/result.ts';

type Answer = {
  success: boolean;
  errors: { id: string; [field: string]: unknown }[];
  data: Record<string, unknown>;
};

const answer = (stdout: string) => envelope(stdout).result as Answer;

const exists = (path: string) =>
  Deno.lstat(path).then(
    () => true,
    () => false,
  );

const ace = (cwd: string, ...args: string[]) =>
  runAce({ args: [...args, '--json'], cwd, runner: withRealGit(fakeStack().runner) });

// A repository `acme` with a `frontend` folder and the project in `services/api`, committed on
// `main`; `extra` goes into its ace.yaml.
async function monorepo(name: string, extra: string[] = []) {
  const { base } = await createProject(`subfolder-${name}`);
  const top = join(base, 'acme');
  const project = join(top, 'services', 'api');

  await Deno.remove(join(base, 'shop'), { recursive: true });
  await Deno.mkdir(project, { recursive: true });
  await Deno.mkdir(join(top, 'frontend'));
  await Deno.writeTextFile(join(top, 'frontend', 'index.html'), '<p>web</p>\n');
  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText(extra));
  await Deno.writeTextFile(join(project, 'compose.yaml'), composeText);
  await git(top, 'init', '-q', '-b', 'main');
  await git(top, 'add', '.');
  await git(top, 'commit', '-q', '-m', 'init');

  const worktree = join(base, 'acme-workspaces', 'fix');

  return { base, top, project, worktree, folder: join(worktree, 'services', 'api') };
}

const composeName = (workspace: string, folder: string) =>
  composeProjectName({ project: 'shop', workspace, folder });

Deno.test('a project below the top of its repository is its own checkout', async () => {
  const { base, top, project } = await monorepo('resolve');

  const resolved = await Resolve.execute({ directory: project });

  assertEquals(resolved.workspaceName, 'default');
  assertEquals(resolved.projectRoot, project);
  assertEquals(resolved.projectPath, join('services', 'api'));
  assertEquals(resolved.workspaceRoot, project);
  assertEquals(resolved.worktreeRoot, top);
  assertEquals(Object.keys(resolved.manifest.repositories), ['project']);
  assertEquals(resolved.composeProject, await composeName('default', project));
  assertEquals(await workspacesRoot(resolved.manifest, project), join(base, 'acme-workspaces'));
});

Deno.test('`git config ace.workspacesRoot` starts at the top of the repository', async () => {
  const { base, top, project } = await monorepo('config-root');

  await git(top, 'config', 'ace.workspacesRoot', '../elsewhere');

  const resolved = await Resolve.execute({ directory: project });

  assertEquals(await workspacesRoot(resolved.manifest, project), join(base, 'elsewhere'));
});

Deno.test('`workspaces.root` still starts at the folder of ace.yaml', async () => {
  const { top, project } = await monorepo('manifest-root', ['workspaces: { root: ../spaces }']);

  const resolved = await Resolve.execute({ directory: project });

  assertEquals(await workspacesRoot(resolved.manifest, project), join(top, 'services', 'spaces'));
});

Deno.test(
  'up -w makes a worktree of the whole repository with Ace in the project folder',
  async () => {
    const { top, project, worktree, folder } = await monorepo('up');

    const up = await ace(project, 'up', '-w', 'fix');

    assertEquals(up.code, 0, up.stdout);
    assertEquals(await Deno.readTextFile(join(worktree, 'frontend', 'index.html')), '<p>web</p>\n');
    assertEquals((await Deno.lstat(join(worktree, '.git'))).isFile, true);
    assertEquals(await git(worktree, 'branch', '--show-current'), 'ace/fix');
    assertEquals(await exists(join(folder, '.ace', '.gitignore')), true);
    assertEquals(await exists(join(worktree, '.ace')), false);
    assertEquals(await git(worktree, 'status', '--porcelain'), '');
    assertEquals(
      (await git(top, 'worktree', 'list', '--porcelain'))
        .split('\n')
        .filter((line) => line.startsWith('worktree ')),
      [`worktree ${top}`, `worktree ${worktree}`],
    );

    const listed = await ace(project, 'workspace', 'list');

    assertEquals(
      (answer(listed.stdout).data as unknown as { name: string; path: string }[]).map(
        ({ name, path }) => [name, path],
      ),
      [
        ['default', project],
        ['fix', folder],
      ],
    );
  },
);

Deno.test('from inside the workspace its project folder resolves to it', async () => {
  const { project, worktree, folder } = await monorepo('inside');

  assertEquals((await ace(project, 'workspace', 'create', 'fix')).code, 0);
  await Deno.mkdir(join(folder, 'src'));

  for (const directory of [folder, join(folder, 'src')]) {
    const resolved = await Resolve.execute({ directory });

    assertEquals(resolved.workspaceName, 'fix', directory);
    assertEquals(resolved.projectRoot, project);
    assertEquals(resolved.projectPath, join('services', 'api'));
    assertEquals(resolved.workspaceRoot, folder);
    assertEquals(resolved.worktreeRoot, worktree);
    assertEquals(resolved.composeProject, await composeName('fix', folder));
  }

  assertEquals(await resultOf(() => Resolve.execute({ directory: worktree })), {
    success: false,
    errors: [{ id: 'project_required' }],
  });

  const selected = await ace(project, 'status', '-w', 'fix');

  assertEquals(selected.code, 0, selected.stdout);
});

Deno.test('a branch without the project folder is refused before anything is written', async () => {
  const { base, top, project } = await monorepo('no-folder');

  await git(top, 'switch', '-q', '-c', 'bare');
  await git(top, 'rm', '-q', '-r', 'services');
  await git(top, 'commit', '-q', '-m', 'no services');
  await git(top, 'switch', '-q', 'main');

  const before = await listTree(base);
  const refused = await ace(project, 'workspace', 'create', 'fix', '--branch', 'project:bare');

  assertEquals(refused.code, 3, refused.stdout);
  assertEquals(answer(refused.stdout).errors, [
    { id: 'workspace_project_folder_missing', branch: 'bare', folder: join('services', 'api') },
  ]);

  assertEquals(await listTree(base), before);
});

Deno.test('removing the workspace removes the whole worktree', async () => {
  const { base, top, project, worktree } = await monorepo('remove');

  assertEquals((await ace(project, 'workspace', 'create', 'fix')).code, 0);

  const removed = await ace(project, 'workspace', 'remove', 'fix', '--yes');

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(answer(removed.stdout).data.folder, worktree);
  assertEquals(answer(removed.stdout).data.worktrees, [worktree]);
  assertEquals(answer(removed.stdout).data.branchesLeft, [
    { repository: 'project', branch: 'ace/fix' },
  ]);

  assertEquals(await exists(worktree), false);
  assertEquals(await Array.fromAsync(Deno.readDir(join(base, 'acme-workspaces'))), []);
  assertEquals((await git(top, 'worktree', 'list')).split('\n').length, 1);
});

Deno.test('unsaved work anywhere in the worktree keeps the workspace', async () => {
  const { project, worktree } = await monorepo('remove-dirty');

  assertEquals((await ace(project, 'workspace', 'create', 'fix')).code, 0);
  await Deno.writeTextFile(join(worktree, 'frontend', 'notes.txt'), 'mine');

  const refused = await ace(project, 'workspace', 'remove', 'fix', '--yes');

  assertEquals(refused.code, 3, refused.stdout);
  assertEquals(answer(refused.stdout).errors, [{ id: 'workspace_dirty' }]);
  assertEquals(await Deno.readTextFile(join(worktree, 'frontend', 'notes.txt')), 'mine');
});

Deno.test('`mode: directory` below the top still gives a folder workspace', async () => {
  const { top, project } = await monorepo('directory', ['workspaces: { mode: directory }']);

  const created = await ace(project, 'workspace', 'create', 'fix');
  const workspace = join(top, 'services', 'shop-workspaces', 'fix');

  assertEquals(created.code, 0, created.stdout);
  assertEquals((await Array.fromAsync(Deno.readDir(workspace))).map(({ name }) => name).sort(), [
    '.ace',
    'ace.yaml',
    'compose.yaml',
  ]);

  assertEquals(await git(top, 'worktree', 'list').then((list) => list.split('\n').length), 1);
});

Deno.test(
  'a second clone sharing the workspaces folder is still refused the same name',
  async () => {
    const { base, top, project } = await monorepo('clones');

    assertEquals((await ace(project, 'workspace', 'create', 'fix')).code, 0);
    await git(base, 'clone', '-q', top, 'acme-two');

    const second = join(base, 'acme-two');
    await git(second, 'config', 'ace.workspacesRoot', '../acme-workspaces');

    const refused = await ace(join(second, 'services', 'api'), 'workspace', 'create', 'fix');

    assertEquals(refused.code, 3, refused.stdout);
    assertEquals(answer(refused.stdout).errors, [
      {
        id: 'workspaces_folder_shared',
        checkout: project,
        folder: join(base, 'acme-workspaces'),
        suggested: '../acme-two-workspaces',
      },
    ]);

    // The first clone's own workspace is not another's.
    const again = await ace(project, 'workspace', 'create', 'other');

    assertEquals(again.code, 0, again.stdout);
  },
);

Deno.test(
  'the worktree gets the environment files Git does not hold, in the project folder',
  async () => {
    const { base } = await createProject('subfolder-env');
    await Deno.remove(join(base, 'shop'), { recursive: true });

    const top = join(base, 'acme');
    const project = join(top, 'services', 'api');

    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText());
    await Deno.writeTextFile(join(project, 'compose.yaml'), composeText);
    await Deno.writeTextFile(join(project, '.gitignore'), '.env\n');
    await Deno.writeTextFile(join(project, '.env'), 'FILE=.env\n');
    await git(top, 'init', '-q', '-b', 'main');
    await git(top, 'add', '.');
    await git(top, 'commit', '-q', '-m', 'init');

    const folder = join(base, 'acme-workspaces', 'fix', 'services', 'api');
    const created = await ace(project, 'workspace', 'create', 'fix');

    assertEquals(created.code, 0, created.stdout);
    assertEquals(await Deno.readTextFile(join(folder, '.env')), 'FILE=.env\n');

    // A copy deleted later is given again.
    await Deno.remove(join(folder, '.env'));

    const up = await ace(project, 'up', '-w', 'fix');

    assertEquals(up.code, 0, up.stdout);
    assertEquals(await Deno.readTextFile(join(folder, '.env')), 'FILE=.env\n');
  },
);

Deno.test('doctor and prune see the workspace at its project folder', async () => {
  const { project, folder } = await monorepo('doctor');

  assertEquals((await ace(project, 'workspace', 'create', 'fix')).code, 0);

  const doctor = await ace(project, 'doctor');

  const data = answer(doctor.stdout).data as {
    project: { workspaces: { name: string; path: string; isolation: unknown }[] };
  };

  assertEquals(doctor.code, 0, doctor.stdout);
  assertEquals(data.project.workspaces, [
    { name: 'default', path: project, isolation: 'ok' },
    { name: 'fix', path: folder, isolation: 'ok' },
  ]);

  const pruned = await ace(project, 'workspace', 'prune', '--yes');

  assertEquals(pruned.code, 0, pruned.stdout);
  assertEquals(await exists(join(folder, '.ace')), true);
});

type Report = Record<string, unknown>;

const reportOf = (stdout: string) => (JSON.parse(stdout) as { report: Report }).report;

const quietAce = (cwd: string, ...args: string[]) =>
  runAce({ args: [...args, '--json', '--quiet'], cwd, runner: withRealGit(fakeStack().runner) });

const loudAce = (cwd: string, ...args: string[]) =>
  runAce({ args, cwd, runner: withRealGit(fakeStack().runner) });

const withId = (id: string, extra: string[] = []) =>
  manifestText(extra).replace('project: { id: shop }', `project: { id: ${id} }`);

// A repository `acme` with two projects, `api` and `web`, committed on `main`. `ids` gives their
// project ids; `uncommitted` leaves those ace.yaml files out of the commit.
async function twoProjects(
  name: string,
  options: { ids?: [string, string]; extra?: string[]; uncommitted?: string[] } = {},
) {
  const { ids = ['api', 'web'], extra = [], uncommitted = [] } = options;
  const { base } = await createProject(`shared-${name}`);
  const top = join(base, 'acme');
  const api = join(top, 'api');
  const web = join(top, 'web');

  await Deno.remove(join(base, 'shop'), { recursive: true });

  for (const [project, id] of [
    [api, ids[0]],
    [web, ids[1]],
  ]) {
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(join(project, 'ace.yaml'), withId(id, extra));
    await Deno.writeTextFile(join(project, 'compose.yaml'), composeText);
  }

  await git(top, 'init', '-q', '-b', 'main');
  await git(top, 'add', '.');

  for (const folder of uncommitted) {
    await git(top, 'rm', '-q', '--cached', join(folder, 'ace.yaml'));
  }

  await git(top, 'commit', '-q', '-m', 'init');

  const worktree = join(base, 'acme-workspaces', 'fix');

  return { base, top, api, web, worktree };
}

const worktreeList = async (top: string) =>
  (await git(top, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree '));

const listed = async (cwd: string) =>
  (
    answer((await ace(cwd, 'workspace', 'list')).stdout).data as unknown as {
      name: string;
      path: string;
      stack: string;
    }[]
  ).map(({ name, path, stack }) => [name, path, stack]);

Deno.test('a second project of the repository takes the worktree the first one made', async () => {
  const { top, api, web, worktree } = await twoProjects('up');

  const first = await quietAce(api, 'up', '-w', 'fix');

  assertEquals(first.code, 0, first.stdout);
  assertEquals(reportOf(first.stdout).branchesCheckedOut, [
    { branch: 'ace/fix', folder: worktree },
  ]);

  assertEquals(reportOf(first.stdout).worktreeShared, undefined);

  // Not the second clone `workspaces_folder_shared` is about.
  const second = await quietAce(web, 'up', '-w', 'fix');

  assertEquals(second.code, 0, second.stdout);
  assertEquals(reportOf(second.stdout).worktreeShared, [{ folder: worktree, branch: 'ace/fix' }]);
  assertEquals(reportOf(second.stdout).branchesCheckedOut, undefined);
  assertEquals(await exists(join(worktree, 'web', '.ace', '.gitignore')), true);
  assertEquals(await exists(join(worktree, 'api', '.ace', '.gitignore')), true);
  assertEquals(await exists(join(worktree, '.ace')), false);
  assertEquals(await git(worktree, 'branch', '--show-current'), 'ace/fix');
  assertEquals(await git(worktree, 'status', '--porcelain'), '');
  assertEquals(await worktreeList(top), [`worktree ${top}`, `worktree ${worktree}`]);

  const again = await quietAce(web, 'up', '-w', 'fix');

  assertEquals(again.code, 0, again.stdout);
  assertEquals(reportOf(again.stdout).worktreeShared, undefined);

  const listedFromWeb = await ace(web, 'workspace', 'list');

  assertEquals(
    (answer(listedFromWeb.stdout).data as unknown as { name: string; path: string }[]).map(
      ({ name, path }) => [name, path],
    ),
    [
      ['default', web],
      ['fix', join(worktree, 'web')],
    ],
  );
});

Deno.test('taking the worktree of another project says so', async () => {
  const { api, web, worktree } = await twoProjects('notice');

  assertEquals((await ace(api, 'workspace', 'create', 'fix')).code, 0);

  const created = await loudAce(web, 'workspace', 'create', 'fix');

  assertEquals(created.code, 0, created.stderr);
  assertStringIncludes(
    created.stderr,
    `Workspace fix uses the worktree at ${worktree}, already there for this repository on branch ace/fix.`,
  );
});

// A repository of two projects where `api` made workspace `fix` and its worktree is on no branch.
async function detachedWorktree(name: string) {
  const { api, web, worktree } = await twoProjects(name);

  assertEquals((await ace(api, 'workspace', 'create', 'fix')).code, 0);
  await git(worktree, 'checkout', '-q', '--detach');

  return { web, worktree, commit: await git(worktree, 'rev-parse', 'HEAD') };
}

Deno.test('taking a worktree on no branch reports the commit it is on', async () => {
  const { web, worktree, commit } = await detachedWorktree('detached-report');

  const created = await quietAce(web, 'workspace', 'create', 'fix');

  assertEquals(created.code, 0, created.stdout);
  assertEquals(reportOf(created.stdout).worktreeShared, [
    { folder: worktree, branch: null, commit },
  ]);
});

Deno.test('taking a worktree on no branch says which commit it is on', async () => {
  const { web, worktree, commit } = await detachedWorktree('detached-notice');

  const created = await loudAce(web, 'workspace', 'create', 'fix');

  assertEquals(created.code, 0, created.stderr);
  assertStringIncludes(
    created.stderr,
    `Workspace fix uses the worktree at ${worktree}, already there for this repository, on no branch (commit ${commit.slice(0, 12)}).`,
  );
});

Deno.test('the first project to make the worktree chooses its branch', async () => {
  const { top, api, web, worktree } = await twoProjects('branch', {
    extra: ['workspaces: { branchPrefix: team/ }'],
  });

  await git(top, 'branch', 'other');
  assertEquals((await ace(api, 'workspace', 'create', 'fix')).code, 0);

  const asked = await quietAce(web, 'workspace', 'create', 'fix', '--branch', 'project:other');

  assertEquals(asked.code, 0, asked.stdout);
  assertEquals(reportOf(asked.stdout).worktreeShared, [{ folder: worktree, branch: 'team/fix' }]);
  assertEquals(await git(worktree, 'branch', '--show-current'), 'team/fix');
  assertEquals(await exists(join(worktree, 'web', '.ace', '.gitignore')), true);
});

Deno.test(
  'a worktree on a branch without the project folder is refused, and not listed',
  async () => {
    const { base, top, api, web } = await twoProjects('no-folder');

    await git(top, 'switch', '-q', '-c', 'bare');
    await git(top, 'rm', '-q', '-r', 'web');
    await git(top, 'commit', '-q', '-m', 'no web');
    await git(top, 'switch', '-q', 'main');

    const made = await ace(api, 'workspace', 'create', 'fix', '--branch', 'project:bare');

    assertEquals(made.code, 0, made.stdout);
    assertEquals(await listed(web), [['default', web, 'none']]);

    const before = await listTree(base);
    const refused = await ace(web, 'workspace', 'create', 'fix');

    assertEquals(refused.code, 3, refused.stdout);
    assertEquals(answer(refused.stdout).errors, [
      { id: 'workspace_project_folder_missing', branch: 'bare', folder: 'web' },
    ]);

    assertEquals(await listTree(base), before);
  },
);

Deno.test('a worktree on no branch without the project folder is refused', async () => {
  const { base, top, api, web, worktree } = await twoProjects('no-folder-detached');

  await git(top, 'switch', '-q', '-c', 'bare');
  await git(top, 'rm', '-q', '-r', 'web');
  await git(top, 'commit', '-q', '-m', 'no web');
  await git(top, 'switch', '-q', 'main');
  assertEquals((await ace(api, 'workspace', 'create', 'fix', '--branch', 'project:bare')).code, 0);
  await git(worktree, 'checkout', '-q', '--detach');
  const commit = await git(worktree, 'rev-parse', 'HEAD');

  const before = await listTree(base);
  const refused = await ace(web, 'workspace', 'create', 'fix');

  assertEquals(refused.code, 3, refused.stdout);
  assertEquals(answer(refused.stdout).errors, [
    {
      id: 'workspace_project_folder_missing',
      reason: 'detached',
      worktree,
      commit: commit.slice(0, 12),
      folder: 'web',
    },
  ]);

  assertEquals(await listTree(base), before);
});

Deno.test('the list shows the worktree another project made, with no stack', async () => {
  const { api, web, worktree } = await twoProjects('list');

  assertEquals((await ace(api, 'workspace', 'create', 'fix')).code, 0);

  assertEquals(await listed(web), [
    ['default', web, 'none'],
    ['fix', join(worktree, 'web'), 'none'],
  ]);
});

Deno.test('two projects of one repository with the same id are refused a workspace', async () => {
  const { base, api, web } = await twoProjects('same-id', { ids: ['shop', 'shop'] });

  const before = await listTree(base);

  for (const [project, other] of [
    [api, 'web'],
    [web, 'api'],
  ]) {
    const refused = await ace(project, 'up', '-w', 'fix');

    assertEquals(refused.code, 3, refused.stdout);
    assertEquals(answer(refused.stdout).errors, [
      { id: 'project_id_shared', project: 'shop', folder: other },
    ]);
  }

  assertEquals(await listTree(base), before);
});

Deno.test('a project at the top shares its id check with one below it', async () => {
  const { top, web } = await twoProjects('same-id-top', { ids: ['api', 'shop'] });

  await Deno.writeTextFile(join(top, 'ace.yaml'), manifestText());
  await Deno.writeTextFile(join(top, 'compose.yaml'), composeText);
  await git(top, 'add', '.');
  await git(top, 'commit', '-q', '-m', 'top project');

  const refused = await ace(top, 'workspace', 'create', 'fix');

  assertEquals(refused.code, 3, refused.stdout);
  assertEquals(answer(refused.stdout).errors, [
    { id: 'project_id_shared', project: 'shop', folder: 'web' },
  ]);

  const fromWeb = await ace(web, 'workspace', 'create', 'fix');

  assertEquals(answer(fromWeb.stdout).errors, [
    { id: 'project_id_shared', project: 'shop', folder: '.' },
  ]);
});

Deno.test(
  'a project with no committed ace.yaml reads the main one in a shared worktree',
  async () => {
    const { api, web, worktree } = await twoProjects('uncommitted', { uncommitted: ['api'] });

    assertEquals((await ace(web, 'workspace', 'create', 'fix')).code, 0);
    assertEquals(await exists(join(worktree, 'api', 'ace.yaml')), false);

    const folder = join(worktree, 'api');
    const resolved = await Resolve.execute({ directory: folder });

    assertEquals(resolved.workspaceName, 'fix');
    assertEquals(resolved.projectRoot, api);
    assertEquals(resolved.projectPath, 'api');
    assertEquals(resolved.workspaceRoot, folder);
    assertEquals(resolved.worktreeRoot, worktree);
    assertEquals(resolved.manifest.project.id, 'api');
    assertEquals(
      resolved.composeProject,
      await composeProjectName({
        project: 'api',
        workspace: 'fix',
        folder,
      }),
    );
  },
);

Deno.test(
  'a second clone of a repository with two projects is still refused the name',
  async () => {
    const { base, top, api, web } = await twoProjects('clones');

    assertEquals((await ace(api, 'workspace', 'create', 'fix')).code, 0);
    assertEquals((await ace(web, 'workspace', 'create', 'fix')).code, 0);
    await git(base, 'clone', '-q', top, 'acme-two');

    const second = join(base, 'acme-two');
    await git(second, 'config', 'ace.workspacesRoot', '../acme-workspaces');

    const refused = await ace(join(second, 'web'), 'workspace', 'create', 'fix');

    assertEquals(refused.code, 3, refused.stdout);
    assertEquals(answer(refused.stdout).errors, [
      {
        id: 'workspaces_folder_shared',
        checkout: web,
        folder: join(base, 'acme-workspaces'),
        suggested: '../acme-two-workspaces',
      },
    ]);
  },
);
