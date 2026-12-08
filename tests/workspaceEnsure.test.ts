import { assert, assertEquals } from '@std/assert';
import { basename, join } from '@std/path';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import {
  cloneProject,
  createMultiRepositoryProject,
  createNestedRepositoryProject,
  createProject,
  createRepositoryProject,
  envelope,
  git,
  manifestText,
  runAce,
  symlink,
  withRealGit,
} from './helpers/derivedProject.ts';

type Refusal = {
  success: boolean;
  errors: { id: string; [parameter: string]: unknown }[];
  details?: Record<string, unknown>;
};

const refusal = (stdout: string) => envelope(stdout).result as Refusal;

const create = (
  name: string,
  cwd: string,
  runner = withRealGit(fakeStack().runner),
  more: string[] = [],
) => runAce({ args: ['workspace', 'create', name, '--json', ...more], cwd, runner });

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

Deno.test('a second clone cannot take over a workspace the first clone made', async () => {
  const { base, project } = await createRepositoryProject('ensure-hijack');
  const copy = await cloneProject(base, project);
  const workspace = join(base, 'shop-workspaces', 'feature');
  const markerFile = join(workspace, '.ace', 'workspace.json');

  assertEquals((await create('feature', project)).code, 0);

  assertEquals(await exists(markerFile), false);

  const refused = await create('feature', copy);

  const shared = {
    id: 'workspaces_folder_shared',
    checkout: project,
    folder: join(base, 'shop-workspaces'),
    suggested: `../${basename(copy)}-workspaces`,
  };

  assertEquals(refused.code, 3);
  assertEquals(refusal(refused.stdout).errors, [shared]);

  const upRefused = await runAce({
    args: ['up', '-w', 'feature', '--json'],
    cwd: copy,
    runner: withRealGit(fakeStack().runner),
  });

  assertEquals(refusal(upRefused.stdout).errors, [shared]);
  assertEquals(await exists(markerFile), false);

  const listed = await runAce({
    args: ['workspace', 'list', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(
    (envelope(listed.stdout).result.data as { name: string }[]).map((entry) => entry.name),
    ['default', 'feature'],
  );
});

Deno.test('a marker of another project makes the folder owned elsewhere', async () => {
  const { base, project } = await createProject('ensure-other');
  const workspace = join(base, 'shop-workspaces', 'feature');

  await Deno.mkdir(join(workspace, '.ace'), { recursive: true });

  const foreign = {
    schemaVersion: 1,
    project: 'other',
    workspace: 'feature',
    primaryRoot: project,
  };

  await Deno.writeTextFile(join(workspace, '.ace', 'workspace.json'), JSON.stringify(foreign));

  const refused = await create('feature', project);

  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_owned_elsewhere' }]);
  assertEquals(refusal(refused.stdout).details?.stderr, `The workspace belongs to ${project}`);
  assertEquals(
    JSON.parse(await Deno.readTextFile(join(workspace, '.ace', 'workspace.json'))),
    foreign,
  );
});

Deno.test('a folder with unrelated content is refused before anything is changed', async () => {
  const { base, project } = await createProject('ensure-unrelated');
  const workspace = join(base, 'shop-workspaces', 'feature');

  await Deno.mkdir(workspace, { recursive: true });
  await Deno.writeTextFile(join(workspace, 'mine.txt'), 'user data');

  const refused = await create('feature', project);

  assertEquals(refused.code, 3);
  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_path_exists' }]);
  assertEquals(refusal(refused.stdout).details?.stderr, 'mine.txt');
  assertEquals(await Deno.readTextFile(join(workspace, 'mine.txt')), 'user data');
  assertEquals(await exists(join(workspace, '.ace')), false);
  assertEquals(await exists(join(workspace, 'compose.yaml')), false);
});

Deno.test('an empty existing folder becomes a workspace', async () => {
  const { base, project } = await createProject('ensure-empty');
  const workspace = join(base, 'shop-workspaces', 'feature');

  await Deno.mkdir(workspace, { recursive: true });

  const { code, stdout } = await create('feature', project);

  assertEquals(code, 0, stdout);
  assertEquals(JSON.parse(await Deno.readTextFile(join(workspace, '.ace', 'workspace.json'))), {
    schemaVersion: 1,
    project: 'shop',
    workspace: 'feature',
    primaryRoot: project,
  });
});

Deno.test('a creation interrupted before its end is finished by running it again', async () => {
  const { base, project } = await createRepositoryProject('ensure-resume');
  const workspace = join(base, 'shop-workspaces', 'feature');
  const runner = withRealGit(fakeStack().runner);

  assertEquals((await create('feature', project, runner)).code, 0);
  await Deno.remove(join(workspace, '.ace'), { recursive: true });

  const again = await create('feature', project, runner);

  assertEquals(again.code, 0, again.stdout);
  assertEquals((envelope(again.stdout).result.data as { created: boolean }).created, true);
  assertEquals(await Deno.readTextFile(join(workspace, '.ace', '.gitignore')), '*\n');

  assertEquals(
    await git(project, 'worktree', 'list', '--porcelain').then((o) => o.split('worktree ').length),
    3,
  );
});

Deno.test('copied definition files left by an interrupted creation are accepted', async () => {
  const { base, project } = await createProject('ensure-copies');
  const workspace = join(base, 'shop-workspaces', 'feature');

  await Deno.mkdir(workspace, { recursive: true });
  await Deno.copyFile(join(project, 'compose.yaml'), join(workspace, 'compose.yaml'));

  const { code, stdout } = await create('feature', project);

  assertEquals(code, 0, stdout);
  assertEquals(await exists(join(workspace, 'ace.yaml')), true);
});

Deno.test('a workspace folder that is a symlink is refused', async () => {
  const { base, project } = await createProject('ensure-link');
  const outside = join(base, 'outside');

  await Deno.mkdir(outside);
  await Deno.mkdir(join(base, 'shop-workspaces'));
  await symlink(outside, join(base, 'shop-workspaces', 'feature'));

  const refused = await create('feature', project);

  assertEquals(refusal(refused.stdout).errors, [{ id: 'source_path_invalid' }]);
  assertEquals([...Deno.readDirSync(outside)], []);
});

Deno.test('a checked-out .ace symlink is refused and nothing is written outside', async () => {
  const { base, project } = await createRepositoryProject('ensure-ace-link');
  const outside = join(base, 'outside');

  await Deno.mkdir(outside);
  await symlink(outside, join(project, '.ace'));
  await git(project, 'add', '.ace');
  await git(project, 'commit', '-q', '-m', 'link');

  const refused = await create('feature', project);

  assertEquals(refused.code, 2);
  assertEquals(refusal(refused.stdout).errors, [{ id: 'source_path_invalid' }]);
  assertEquals([...Deno.readDirSync(outside)], []);
});

Deno.test('a marker file that is a symlink is not written through', async () => {
  const { base, project } = await createRepositoryProject('ensure-marker-link');
  const outside = join(base, 'outside.json');

  await Deno.writeTextFile(outside, 'untouched');
  await Deno.mkdir(join(project, '.ace'));
  await symlink(outside, join(project, '.ace', '.gitignore'));
  await git(project, 'add', '-f', '.ace/.gitignore');
  await git(project, 'commit', '-q', '-m', 'link');

  const refused = await create('feature', project);

  assertEquals(refusal(refused.stdout).errors, [{ id: 'source_path_invalid' }]);
  assertEquals(await Deno.readTextFile(outside), 'untouched');
});

Deno.test('a workspace whose folder was deleted by hand can be created again', async () => {
  const { base, project } = await createRepositoryProject('ensure-prune');
  const workspace = join(base, 'shop-workspaces', 'feature');
  const runner = withRealGit(fakeStack().runner);

  assertEquals((await create('feature', project, runner)).code, 0);
  await Deno.remove(workspace, { recursive: true });

  const again = await create('feature', project, runner);

  assertEquals(again.code, 0, again.stdout);
  assertEquals(await exists(join(workspace, '.git')), true);
  assertEquals(await git(workspace, 'branch', '--show-current'), 'ace/feature');
});

Deno.test(
  'a Git refusal that is not about the branch keeps git_failed and its message',
  async () => {
    const { project } = await createRepositoryProject('ensure-gitfail');
    const runner = withRealGit(fakeStack().runner);

    await git(project, 'branch', 'ace/taken');

    const refused = await create('other', project, runner, ['--branch', 'app:ace/taken/deeper']);

    assertEquals(refused.code, 3);
    assertEquals(refusal(refused.stdout).errors, [{ id: 'git_failed' }]);
    assertEquals(refusal(refused.stdout).details?.tool, 'git');
    assert(String(refusal(refused.stdout).details?.stderr).includes('ace/taken'), refused.stdout);
  },
);

Deno.test(
  'an environment file copied into a workspace never touches .git/info/exclude',
  async () => {
    const { base, project } = await createRepositoryProject('ensure-exclude');

    await Deno.writeTextFile(
      join(project, 'ace.yaml'),
      manifestText([
        'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: .env.example, destination: .env, workspaceSource: primary }] } }',
      ]).replace('repositories: { app: { path: ., baseRef: main } }\n', ''),
    );

    await Deno.writeTextFile(join(project, '.env.example'), 'A=1\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'env');

    const exclude = join(project, '.git', 'info', 'exclude');
    const before = await Deno.readTextFile(exclude);

    const { code, stdout } = await create('feature', project);

    assertEquals(code, 0, stdout);
    assertEquals(
      await Deno.readTextFile(join(base, 'shop-workspaces', 'feature', '.env')),
      'A=1\n',
    );

    assertEquals(await Deno.readTextFile(exclude), before);
  },
);

async function envProject(name: string, destination = '.env') {
  const created = await createRepositoryProject(name);

  await Deno.writeTextFile(
    join(created.project, 'ace.yaml'),
    manifestText([
      `repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: .env.example, destination: ${destination}, workspaceSource: primary }] } }`,
    ]).replace('repositories: { app: { path: ., baseRef: main } }\n', ''),
  );

  return created;
}

Deno.test(
  'an environment file with a missing source is refused before any worktree exists',
  async () => {
    const { base, project } = await envProject('ensure-envmissing');

    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'manifest');

    const refused = await create('feature', project);

    assertEquals(refused.code, 2);
    assertEquals(refusal(refused.stdout).errors, [{ id: 'source_path_invalid' }]);
    assertEquals(
      refusal(refused.stdout).details?.stderr,
      `${join(project, '.env.example')} does not exist`,
    );

    assertEquals(await exists(join(base, 'shop-workspaces', 'feature')), false);
    assertEquals(await git(project, 'branch', '--list', 'ace/feature'), '');
  },
);

Deno.test('the primary environment file is copied into the new worktree', async () => {
  const { base, project } = await envProject('ensure-envcopy');

  await Deno.writeTextFile(join(project, '.env.example'), 'KEY=value\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'manifest');

  assertEquals((await create('feature', project)).code, 0);
  assertEquals(
    await Deno.readTextFile(join(base, 'shop-workspaces', 'feature', '.env')),
    'KEY=value\n',
  );
});

Deno.test('an environment file already in the workspace is never overwritten', async () => {
  const { base, project } = await envProject('ensure-envkeep', 'kept.env');

  await Deno.writeTextFile(join(project, '.env.example'), 'FROM=primary\n');
  await Deno.writeTextFile(join(project, 'kept.env'), 'FROM=tracked\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'tracked env');

  assertEquals((await create('feature', project)).code, 0);
  assertEquals(
    await Deno.readTextFile(join(base, 'shop-workspaces', 'feature', 'kept.env')),
    'FROM=tracked\n',
  );
});

Deno.test('a workspace-sourced file that is missing keeps its path in the failure', async () => {
  const { project } = await createRepositoryProject('ensure-envworkspace');

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText([
      'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: missing.env, destination: .env, workspaceSource: example }] } }',
    ]).replace('repositories: { app: { path: ., baseRef: main } }\n', ''),
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'manifest');

  const refused = await create('feature', project);

  assertEquals(refusal(refused.stdout).errors, [{ id: 'workspace_creation_failed' }]);
  assert(String(refusal(refused.stdout).details?.stderr).includes('missing.env'), refused.stdout);
});

const composeArgv = (stack: ReturnType<typeof fakeStack>) =>
  stack.requests.find((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'config')?.argv;

Deno.test(
  'a named workspace of a multi-repository project runs Compose inside its folder',
  async () => {
    const { base, project } = await createMultiRepositoryProject('ensure-multi');

    const stack = fakeStack({
      services: ['server', 'web'],
      published: {
        server: { variable: 'ACE_PORT_SERVER', target: 8080 },
        web: { variable: 'ACE_PORT_WEB', target: 80 },
      },
    });

    const { code, stdout } = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(stack.runner),
    });

    const workspace = join(base, 'multi-fixture-workspaces', 'feature');

    assertEquals(code, 0, stdout);
    assertEquals(composeArgv(stack)?.slice(0, 6), [
      'compose',
      '-f',
      join(workspace, 'definition', 'compose.yaml'),
      '--project-directory',
      workspace,
      '--project-name',
    ]);

    for (const folder of ['backend', 'frontend', 'definition']) {
      assertEquals(await exists(join(workspace, folder, '.git')), true, folder);
    }
  },
);

Deno.test(
  'a named workspace with a repository at a sub-path runs Compose inside its folder',
  async () => {
    const { base, project } = await createNestedRepositoryProject('ensure-nested');
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(stack.runner),
    });

    const workspace = join(base, 'shop-workspaces', 'feature');

    assertEquals(code, 0, stdout);
    assertEquals(composeArgv(stack)?.slice(0, 6), [
      'compose',
      '-f',
      join(workspace, 'compose.yaml'),
      '--project-directory',
      workspace,
      '--project-name',
    ]);

    // The definition lives outside the worktree, so Ensure copied it next to it.
    assertEquals(
      await Deno.readTextFile(join(workspace, 'compose.yaml')),
      await Deno.readTextFile(join(project, 'compose.yaml')),
    );

    assertEquals(
      await Deno.readTextFile(join(workspace, 'ace.yaml')),
      await Deno.readTextFile(join(project, 'ace.yaml')),
    );

    assertEquals(await exists(join(workspace, 'app', '.git')), true);
  },
);

Deno.test('a compose file missing from the workspace is named in the failure', async () => {
  const { base, project } = await createNestedRepositoryProject('ensure-missingcompose');
  const runner = withRealGit(fakeStack().runner);

  assertEquals((await create('feature', project, runner)).code, 0);

  const missing = join(base, 'shop-workspaces', 'feature', 'compose.yaml');

  await Deno.remove(missing);

  const refused = await runAce({ args: ['logs', '-w', 'feature', '--json'], cwd: project, runner });

  assertEquals(refusal(refused.stdout).errors, [{ id: 'definition_missing', file: `${missing}` }]);

  // `up` links it again, also one deleted by hand.
  const up = await runAce({ args: ['up', '-w', 'feature', '--json'], cwd: project, runner });

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await exists(missing), true);
});

Deno.test('task environment files of a named workspace come from the workspace', async () => {
  const { base, project } = await createNestedRepositoryProject('ensure-taskenv', [
    'tasks: { t: { service: web, argv: [go], environmentFiles: [.env.task] } }',
  ]);

  await Deno.writeTextFile(join(project, 'app', '.env.task'), 'WHERE=primary\n');
  await git(join(project, 'app'), 'add', '-f', '.env.task');
  await git(join(project, 'app'), 'commit', '-q', '-m', 'task env');

  const runner = withRealGit(fakeStack().runner);

  assertEquals((await create('feature', project, runner)).code, 0);
  await Deno.writeTextFile(
    join(base, 'shop-workspaces', 'feature', 'app', '.env.task'),
    'WHERE=workspace\n',
  );

  const stack = fakeStack();

  const ran = await runAce({
    args: ['run', 't', '-w', 'feature', '--json'],
    cwd: project,
    runner: withRealGit(stack.runner),
  });

  assertEquals(ran.code, 0, ran.stdout);

  const run = stack.requests.find(
    (r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'run',
  );

  assert(run?.argv.includes('WHERE=workspace'), JSON.stringify(run?.argv));
});

Deno.test(
  'compose environment files are passed to Compose from the definition folder',
  async () => {
    const { project } = await createProject('ensure-envfile');

    await Deno.writeTextFile(
      join(project, 'ace.yaml'),
      manifestText().replace(
        'compose: { files: [compose.yaml] }',
        'compose: { files: [compose.yaml], environmentFiles: [.env.compose] }',
      ),
    );

    await Deno.writeTextFile(join(project, '.env.compose'), 'A=1\n');

    const stack = fakeStack();

    const { code } = await runAce({
      args: ['plan', 'up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);
    assertEquals(composeArgv(stack)?.slice(0, 7), [
      'compose',
      '-f',
      join(project, 'compose.yaml'),
      '--env-file',
      join(project, '.env.compose'),
      '--project-directory',
      project,
    ]);
  },
);

Deno.test(
  'a workspace without its own ace.yaml still resolves every path against its folder',
  async () => {
    const { base, project } = await createNestedRepositoryProject('ensure-primary-manifest');
    const runner = withRealGit(fakeStack().runner);
    const workspace = join(base, 'shop-workspaces', 'feature');

    assertEquals((await create('feature', project, runner)).code, 0);
    await Deno.remove(join(workspace, 'ace.yaml'));

    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(stack.runner),
    });

    assertEquals(code, 0, stdout);
    assertEquals(composeArgv(stack)?.slice(0, 5), [
      'compose',
      '-f',
      join(workspace, 'compose.yaml'),
      '--project-directory',
      workspace,
    ]);
  },
);
