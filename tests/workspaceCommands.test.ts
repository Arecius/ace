import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import {
  createProject,
  createRepositoryProject,
  envelope,
  fixtureProjectName,
  git,
  listTree,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const defaultProject = await fixtureProjectName('ws');
const featureProject = await fixtureProjectName('ws', 'feature');

const lifecycle = (requests: ProcessRequest[]) =>
  requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');

const container = (project: string, status = 'running') => ({
  name: `${project}-web-1`,
  project,
  service: 'web',
  status,
  hostPorts: {},
});

Deno.test('workspace create makes the folder and marker without starting anything', async () => {
  const { base, project } = await createProject('ws');
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);

  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals(envelope(stdout).operation, 'Workspaces.Create');
  assertEquals(envelope(stdout).result.data, {
    name: 'feature',
    workspaceRoot: workspace,
    created: true,
  });

  assertEquals(JSON.parse(await Deno.readTextFile(join(workspace, '.ace', 'workspace.json'))), {
    schemaVersion: 1,
    project: 'shop',
    workspace: 'feature',
    primaryRoot: project,
  });

  assertEquals(await Deno.readTextFile(join(workspace, '.ace', '.gitignore')), '*\n');
  assertEquals(stack.requests, []);
});

Deno.test('workspace create default is refused: default is the project itself', async () => {
  const { base, project } = await createProject('wscreate');
  const before = await listTree(base);
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'default', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 3);
  assertEquals(envelope(stdout).result, {
    success: false,
    errors: [{ id: 'workspace_default_protected' }],
  });

  assertEquals(await listTree(base), before);
  assertEquals(stack.requests, []);

  const plain = await runAce({
    args: ['workspace', 'create', 'default'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(
    plain.stdout,
    "workspace_default_protected: default is the project's own checkout: it cannot be created or removed as a named workspace.\n",
  );
});

Deno.test('workspace create on an existing workspace succeeds and changes nothing', async () => {
  const { base, project } = await createProject('ws');

  await runAce({
    args: ['workspace', 'create', 'feature'],
    cwd: project,
    runner: fakeStack().runner,
  });

  const before = await listTree(base);

  const marker = await Deno.stat(
    join(base, 'shop-workspaces', 'feature', '.ace', 'workspace.json'),
  );

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0);
  assertEquals((envelope(stdout).result.data as { created: boolean }).created, false);
  assertEquals(await listTree(base), before);
  assertEquals(
    (await Deno.stat(join(base, 'shop-workspaces', 'feature', '.ace', 'workspace.json'))).mtime,
    marker.mtime,
  );
});

Deno.test('workspace create no longer takes --services, --root or --profile', async () => {
  const { base, project } = await createProject('ws');
  const before = await listTree(base);

  for (const flags of [
    ['--services', 'web'],
    ['--root', '/tmp/x'],
    ['--profile', 'debug'],
  ]) {
    const { code, stdout } = await runAce({
      args: ['workspace', 'create', 'feature', ...flags, '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(code, 2, flags.join(' '));
    assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }]);
  }

  assertEquals(await listTree(base), before);
});

Deno.test('workspace create --branch puts the repository on that branch', async () => {
  const { project } = await createRepositoryProject('wsgit');
  const runner = withRealGit(fakeStack().runner);

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--branch', 'app:custom', '--json'],
    cwd: project,
    runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(await git(project, 'branch', '--list', 'custom'), '+ custom');
});

Deno.test('workspace list shows default and the named workspaces with their stacks', async () => {
  const { base, project } = await createProject('ws');

  for (const name of ['feature', 'other']) {
    await runAce({ args: ['workspace', 'create', name], cwd: project, runner: fakeStack().runner });
  }

  const stack = fakeStack({
    containers: [container(defaultProject), container(featureProject, 'exited')],
  });

  const { code, stdout } = await runAce({
    args: ['workspace', 'list', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).operation, 'Workspaces.List');
  assertEquals(envelope(stdout).result.data, [
    { name: 'default', path: project, stack: 'running' },
    { name: 'feature', path: join(base, 'shop-workspaces', 'feature'), stack: 'stopped' },
    { name: 'other', path: join(base, 'shop-workspaces', 'other'), stack: 'none' },
  ]);
});

Deno.test('workspace path prints the folder of a named workspace', async () => {
  const { base, project } = await createProject('ws');

  await runAce({
    args: ['workspace', 'create', 'feature'],
    cwd: project,
    runner: fakeStack().runner,
  });

  const printed = await runAce({
    args: ['workspace', 'path', 'feature'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(printed.stdout, `${join(base, 'shop-workspaces', 'feature')}\n`);

  const unknown = await runAce({
    args: ['workspace', 'path', 'ghost', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(unknown.stdout).result.errors, [{ id: 'workspace_not_found' }]);
});

async function withWorkspace(extra: string[] = []) {
  const created = await createProject('ws', extra);

  await runAce({
    args: ['workspace', 'create', 'feature'],
    cwd: created.project,
    runner: fakeStack().runner,
  });

  return { ...created, workspace: join(created.base, 'shop-workspaces', 'feature') };
}

const dockerObjects: Record<string, Record<string, string>> = {
  [`volume:${featureProject}_records`]: {
    'com.docker.compose.project': featureProject,
    'com.docker.compose.volume': 'records',
  },
  [`network:${featureProject}_default`]: { 'com.docker.compose.project': featureProject },
};

Deno.test(
  'workspace remove refuses a volume that holds data before removing anything',
  async () => {
    const { project, workspace } = await withWorkspace();
    const stack = fakeStack({ containers: [container(featureProject)], objects: dockerObjects });

    const { code, stdout } = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 2);
    assertEquals(envelope(stdout).result.errors, [{ id: 'data_deletion_not_authorized' }]);
    assertEquals([...stack.containers.keys()], [`${featureProject}-web-1`]);
    assertEquals((await Deno.stat(workspace)).isDirectory, true);
  },
);

// Docker's spellings: `rm`, `-v` for the volumes and `-f` for no question.
Deno.test('workspace rm -f -v is workspace remove --yes --delete-data', async () => {
  const { project, workspace } = await withWorkspace();
  const stack = fakeStack({ containers: [container(featureProject)], objects: dockerObjects });

  const { code, stdout } = await runAce({
    args: ['workspace', 'rm', 'feature', '-f', '-v', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(envelope(stdout).operation, 'Workspaces.Remove');
  assertEquals((envelope(stdout).result.data as { volumes: string[] }).volumes, [
    `${featureProject}_records`,
  ]);

  assertEquals(await Deno.stat(workspace).catch(() => null), null);
});

Deno.test(
  'workspace remove --delete-data removes containers, networks, volumes and the folder',
  async () => {
    const { project, workspace } = await withWorkspace();

    const stack = fakeStack({
      containers: [container(featureProject), container(defaultProject)],
      objects: dockerObjects,
    });

    const { code, stdout } = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--delete-data', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(envelope(stdout).result.data, {
      name: 'feature',
      folder: workspace,
      containers: [`${featureProject}-web-1`],
      networks: [`${featureProject}_default`],
      volumes: [`${featureProject}_records`],
      worktrees: [],
      branchesLeft: [],
    });

    assertEquals(
      stack.requests
        .filter((r) => ['rm', 'network', 'volume'].includes(r.argv[0]) && r.argv.includes('rm'))
        .map((r) => r.argv),
      [
        ['rm', '--force', `${featureProject}-web-1`],
        ['network', 'rm', `${featureProject}_default`],
        ['volume', 'rm', `${featureProject}_records`],
      ],
    );

    assertEquals([...stack.containers.keys()], [`${defaultProject}-web-1`]);
    assertEquals(await Deno.stat(workspace).catch(() => null), null);
  },
);

Deno.test('a volume declared persistent: false is removed without --delete-data', async () => {
  const { project, workspace } = await withWorkspace();

  // The workspace carries its own definition, and that is the one that declares its volumes; the
  // primary says the same, so the workspace copy is still byte-identical to its source.
  for (const folder of [project, workspace]) {
    await Deno.writeTextFile(
      join(folder, 'ace.yaml'),
      manifestText().replace('persistent: true', 'persistent: false'),
    );
  }

  const stack = fakeStack({ objects: dockerObjects });

  const { code, stdout } = await runAce({
    args: ['workspace', 'remove', 'feature', '--yes', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(await Deno.stat(workspace).catch(() => null), null);
});

Deno.test('workspace remove needs --yes under --json and never removes default', async () => {
  const { project, workspace } = await withWorkspace();
  const stack = fakeStack();

  const refused = await runAce({
    args: ['workspace', 'remove', 'feature', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(refused.code, 2);
  assertEquals(envelope(refused.stdout).result.errors, [{ id: 'confirmation_required' }]);
  assertEquals(stack.requests, []);

  const protectedRun = await runAce({
    args: ['workspace', 'remove', 'default', '--yes', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(protectedRun.stdout).result.errors, [
    { id: 'workspace_default_protected' },
  ]);

  const missing = await runAce({
    args: ['workspace', 'remove', 'ghost', '--yes', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(missing.stdout).result.errors, [{ id: 'workspace_not_found' }]);
  assertEquals((await Deno.stat(workspace)).isDirectory, true);
});

Deno.test('workspace remove finishes a removal that was interrupted', async () => {
  const { project, workspace } = await withWorkspace();

  // Containers and networks are already gone; only the folder is left.
  const { code } = await runAce({
    args: ['workspace', 'remove', 'feature', '--yes', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0);
  assertEquals(await Deno.stat(workspace).catch(() => null), null);
});

Deno.test(
  'workspace remove keeps a dirty or unpublished worktree unless --discard-source',
  async () => {
    const { base, project } = await createRepositoryProject('wsgit');
    const runner = withRealGit(fakeStack().runner);
    const workspace = join(base, 'shop-workspaces', 'feature');

    await runAce({ args: ['workspace', 'create', 'feature'], cwd: project, runner });

    const remove = (...flags: string[]) =>
      runAce({
        args: ['workspace', 'remove', 'feature', '--yes', '--json', ...flags],
        cwd: project,
        runner,
      });

    // Untracked file.
    await Deno.writeTextFile(join(workspace, 'notes.txt'), 'x');

    const dirty = await remove();

    assertEquals(envelope(dirty.stdout).result.errors, [{ id: 'workspace_dirty' }]);
    assertEquals((await Deno.stat(workspace)).isDirectory, true);

    // Committed but unpublished work.
    await git(workspace, 'add', 'notes.txt');
    await git(workspace, 'commit', '-q', '-m', 'work');

    const unpublished = await remove();

    assertEquals(envelope(unpublished.stdout).result.errors, [{ id: 'workspace_dirty' }]);

    const discarded = await remove('--discard-source');

    assertEquals(discarded.code, 0, discarded.stdout);
    assertEquals(await Deno.stat(workspace).catch(() => null), null);

    // The worktree is gone; the Git branch it was on is left, and the output says so.
    assertEquals(
      (envelope(discarded.stdout).result.data as { branchesLeft: unknown }).branchesLeft,
      [{ repository: 'app', branch: 'ace/feature' }],
    );

    assertEquals(await git(project, 'branch', '--list', 'ace/feature'), 'ace/feature');
    assertEquals(
      await git(project, 'worktree', 'list', '--porcelain').then((out) => out.includes('feature')),
      false,
    );
  },
);

Deno.test(
  'a clean worktree with nothing unpublished is removed without --discard-source',
  async () => {
    const { base, project } = await createRepositoryProject('wsgit');
    const runner = withRealGit(fakeStack().runner);

    await runAce({ args: ['workspace', 'create', 'feature'], cwd: project, runner });

    const { code, stdout } = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(await Deno.stat(join(base, 'shop-workspaces', 'feature')).catch(() => null), null);
  },
);

Deno.test('the registry-era commands and --allow-destructive are gone', async () => {
  const { project } = await createProject('ws');

  for (const args of [
    ['project', 'register', 'ace.yaml'],
    ['project', 'list'],
    ['recover', '--workspace', 'feature'],
    ['workspace', 'refresh', 'feature'],
    ['workspace', 'expand', 'feature'],
    ['run', 'x', '--allow-destructive'],
    ['workspace', 'remove', 'feature', '--allow-destructive'],
  ]) {
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 2, args.join(' '));
    assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }], args.join(' '));
    assertEquals(stack.requests, []);
  }

  const help = await runAce({ args: ['help'], cwd: project, runner: fakeStack().runner });

  for (const gone of [
    'register',
    'recover',
    'refresh',
    'expand',
    'allow-destructive',
    'project list',
  ]) {
    assertEquals(help.stdout.includes(gone), false, gone);
  }

  assert(help.stdout.includes('  workspace create <name> [--branch repo:branch]\n'));
});

Deno.test(
  'plan up shows the roots, closure, resolved ports and setup of the derived workspace',
  async () => {
    const { project } = await createProject('wsplan');
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['plan', 'up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(envelope(stdout).operation, 'Stacks.Plan');
    assertEquals(envelope(stdout).result.data, {
      roots: ['web', 'store'],
      runtime: ['web', 'store'],
      builds: [],
      repositories: [],
      ports: [{ key: 'web', port: 38080 }],
      setup: { repositories: [], environmentFiles: [] },
    });

    assertEquals(lifecycle(stack.requests), []);
  },
);

Deno.test(
  'plan up of a project whose compose file is missing reports it without compose',
  async () => {
    const { project } = await createProject('wsplan');
    const composePath = join(project, 'compose.yaml');

    await Deno.remove(composePath);

    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['plan', 'up', 'web', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals((envelope(stdout).result.data as { unresolved: unknown }).unresolved, [
      { id: 'definition_missing', file: composePath },
    ]);

    assertEquals(
      stack.requests.filter((r) => r.argv[0] === 'compose'),
      [],
    );
  },
);

Deno.test('doctor reports tools, workspace isolation, orphan stacks and bad markers', async () => {
  const { base, project } = await createProject('wsdoc');

  await runAce({
    args: ['workspace', 'create', 'feature'],
    cwd: project,
    runner: fakeStack().runner,
  });

  await Deno.mkdir(join(base, 'shop-workspaces', 'broken', '.ace'), { recursive: true });
  await Deno.writeTextFile(
    join(base, 'shop-workspaces', 'broken', '.ace', 'workspace.json'),
    '{ nope',
  );

  const before = await listTree(base);

  const at = (stackName: string, directory: string, service = 'web') => ({
    name: `${stackName}-${service}-1`,
    project: stackName,
    service,
    status: 'running',
    hostPorts: {},
    labels: { 'com.docker.compose.project.working_dir': directory },
  });

  const stack = fakeStack({
    containers: [
      // This project: a workspace folder that is gone; one whose marker is broken, which is no
      // orphan as the folder still holds it; and live ones.
      at('ace-shop-gone-12345678', join(base, 'shop-workspaces', 'gone')),
      at('ace-shop-broken-12345678', join(base, 'shop-workspaces', 'broken')),
      at('ace-shop-feature-12345678', join(base, 'shop-workspaces', 'feature')),
      at('ace-shop-default-12345678', project),
      // Another project whose id starts the same way, and one far away: never this project's.
      at('ace-shop-admin-gone-12345678', join(base, 'shop-admin-workspaces', 'gone')),
      at('ace-elsewhere-gone-12345678', '/somewhere/else'),
    ],
    // The volume of the orphan whose folder is gone, and one of a stack that is not an orphan.
    objects: {
      'volume:ace-shop-gone-12345678_records': {
        'com.docker.compose.project': 'ace-shop-gone-12345678',
      },
      'volume:ace-shop-feature-12345678_records': {
        'com.docker.compose.project': 'ace-shop-feature-12345678',
      },
    },
  });

  const { code, stdout } = await runAce({
    args: ['doctor', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(envelope(stdout).operation, 'Diagnostics.Doctor');
  assertEquals(envelope(stdout).result.data, {
    tools: {
      docker: { available: true, version: '27.1.0', message: null },
      compose: { available: true, version: '2.29.0', message: null },
      git: { available: true, version: 'git version 2.45.0', message: null },
    },
    project: {
      id: 'shop',
      manifest: { valid: true, error: null },
      workspaces: [
        { name: 'default', path: project, isolation: 'ok' },
        { name: 'feature', path: join(base, 'shop-workspaces', 'feature'), isolation: 'ok' },
      ],
      orphans: [
        {
          composeProject: 'ace-shop-gone-12345678',
          containers: 1,
          command: 'docker compose --project-name ace-shop-gone-12345678 down --remove-orphans',
          volumes: ['ace-shop-gone-12345678_records'],
          deleteDataCommand: 'docker volume rm ace-shop-gone-12345678_records',
        },
      ],
      leftoverVolumes: [],
      ownerUnknown: [],
      invalidMarkers: [
        {
          folder: join(base, 'shop-workspaces', 'broken'),
          error: { id: 'workspace_marker_invalid' },
        },
      ],
      helpWarnings: [],
      parallelTasks: [],
    },
  });

  assertEquals(await listTree(base), before);
  assertEquals(
    lifecycle(stack.requests).filter((r) => composeTail(r.argv)[0] !== 'version'),
    [],
  );
});

Deno.test('doctor outside a project reports only the tools', async () => {
  const { base } = await createProject('wsdoc');

  const { code, stdout } = await runAce({
    args: ['doctor', '--json'],
    cwd: base,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0);
  assertEquals((envelope(stdout).result.data as { project: unknown }).project, null);
});

Deno.test('doctor reports a missing tool and an isolation failure without failing', async () => {
  const { project } = await createProject('wsdoc');

  const runner = {
    run: (request: ProcessRequest) =>
      request.executable === 'git'
        ? Promise.resolve({
            exitCode: 127,
            signal: null,
            timedOut: false,
            cancelled: false,
            stdout: '',
            stderr: 'git: not found',
            truncated: false,
          })
        : fakeStack({ publishedPort: '9999' }).runner.run(request),
  };

  const { code, stdout } = await runAce({ args: ['doctor', '--json'], cwd: project, runner });

  const data = envelope(stdout).result.data as {
    tools: { git: unknown };
    project: { workspaces: { isolation: unknown }[] };
  };

  assertEquals(code, 0);
  assertEquals(data.tools.git, { available: false, version: null, message: 'git: not found' });
  assertEquals(data.project.workspaces[0].isolation, [{ id: 'port_binding_invalid' }]);
});

Deno.test('doctor tells two projects with a shared name prefix apart', async () => {
  const shop = await createProject('wsdoc');
  const admin = join(shop.base, 'shop-admin');

  await Deno.mkdir(admin);
  await Deno.writeTextFile(
    join(admin, 'ace.yaml'),
    manifestText().replace('id: shop', 'id: shop-admin'),
  );

  await Deno.writeTextFile(
    join(admin, 'compose.yaml'),
    await Deno.readTextFile(join(shop.project, 'compose.yaml')),
  );

  const stackAt = (stackName: string, directory: string) => ({
    name: `${stackName}-web-1`,
    project: stackName,
    service: 'web',
    status: 'running',
    hostPorts: {},
    labels: { 'com.docker.compose.project.working_dir': directory },
  });

  // Both projects have a stack whose workspace folder is gone.
  const stack = fakeStack({
    containers: [
      stackAt('ace-shop-gone-12345678', join(shop.base, 'shop-workspaces', 'gone')),
      stackAt('ace-shop-admin-gone-12345678', join(shop.base, 'shop-admin-workspaces', 'gone')),
    ],
  });

  const orphansOf = async (cwd: string) => {
    const { stdout } = await runAce({ args: ['doctor', '--json'], cwd, runner: stack.runner });

    return (
      envelope(stdout).result.data as { project: { orphans: { composeProject: string }[] } }
    ).project.orphans.map((orphan) => orphan.composeProject);
  };

  assertEquals(await orphansOf(shop.project), ['ace-shop-gone-12345678']);
  assertEquals(await orphansOf(admin), ['ace-shop-admin-gone-12345678']);
});

Deno.test('workspace remove asks on the streams it was given and obeys the answer', async () => {
  const answering = (answer: string, stack = fakeStack()): ProcessRunner => ({
    run: (request: ProcessRequest) =>
      request.executable === '/bin/sh' && request.argv.at(-1)?.includes('read -r answer')
        ? Promise.resolve(outcome({ stdout: answer }))
        : stack.runner.run(request),
  });

  const kept = await withWorkspace();

  const refused = await runAce({
    args: ['workspace', 'remove', 'feature'],
    cwd: kept.project,
    runner: answering('n'),
    inputIsTerminal: true,
  });

  // A no on a terminal is a decline, not a missing terminal.
  assertEquals(refused.code, 3);
  assertEquals(refused.stderr.includes('Remove workspace feature? [y/N]: '), true);
  assertEquals(refused.stdout.includes('confirmation_declined: '), true, refused.stdout);
  assertEquals(`${refused.stdout}${refused.stderr}`.includes('no terminal'), false);
  assertEquals((await Deno.stat(kept.workspace)).isDirectory, true);

  const removed = await runAce({
    args: ['workspace', 'remove', 'feature'],
    cwd: kept.project,
    runner: answering('yes\n'),
    inputIsTerminal: true,
  });

  assertEquals(removed.code, 0, removed.stderr);
  assertEquals(await Deno.stat(kept.workspace).catch(() => null), null);
});

Deno.test('workspace remove of a workspace that does not exist asks nothing', async () => {
  const { project } = await withWorkspace();
  const asked: string[] = [];

  const runner: ProcessRunner = {
    run: (request: ProcessRequest) => {
      if (request.executable === '/bin/sh' && request.argv.at(-1)?.includes('read -r answer')) {
        asked.push('read');

        return Promise.resolve(outcome({ stdout: 'y\n' }));
      }

      return fakeStack().runner.run(request);
    },
  };

  const { code, stderr } = await runAce({
    args: ['workspace', 'remove', 'nope'],
    cwd: project,
    runner,
    inputIsTerminal: true,
  });

  assertEquals(code, 3);
  assertEquals(stderr.includes('Remove workspace nope? [y/N]: '), false);
  assertEquals(asked, []);
});

Deno.test('workspace remove default asks nothing on a terminal and is refused', async () => {
  const { project } = await withWorkspace();
  const asked: string[] = [];

  const runner: ProcessRunner = {
    run: (request: ProcessRequest) => {
      if (request.executable === '/bin/sh' && request.argv.at(-1)?.includes('read -r answer')) {
        asked.push('read');

        return Promise.resolve(outcome({ stdout: 'y\n' }));
      }

      return fakeStack().runner.run(request);
    },
  };

  const { code, stdout } = await runAce({
    args: ['workspace', 'remove', 'default'],
    cwd: project,
    runner,
    inputIsTerminal: true,
  });

  assertEquals(code, 3);
  assertEquals(stdout.includes('workspace_default_protected: '), true, stdout);
  assertEquals(asked, []);
});

// A committed project that declares no repository: its workspaces are worktrees of the checkout.
async function committedProject(name: string) {
  const { base, project } = await createProject(name);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText());
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');

  const runner = withRealGit(fakeStack().runner);
  const ace = (...args: string[]) => runAce({ args, cwd: project, runner });
  const folder = (workspace: string) => join(base, 'shop-workspaces', workspace);
  const head = () => git(project, 'rev-parse', 'HEAD');

  return { project, ace, folder, head };
}

const dataOf = (stdout: string) => envelope(stdout).result.data as Record<string, unknown>;

Deno.test('creating a workspace says the new branch and the commit it was made from', async () => {
  const { ace, folder, head } = await committedProject('ws-start-new');
  const commit = await head();
  const from = `from ${commit.slice(0, 12)} (the commit this checkout is on)`;
  const start = (branch: string) => ({ branch, startCommit: commit, startedFrom: 'checkout' });

  const created = await ace('workspace', 'create', 'fix', '--json');

  assertEquals(created.code, 0, created.stdout);
  assertEquals(dataOf(created.stdout), {
    name: 'fix',
    workspaceRoot: folder('fix'),
    ...start('ace/fix'),
    created: true,
  });

  const read = await ace('workspace', 'create', 'other');

  assertEquals(
    read.stdout,
    `Created workspace other on branch ace/other, ${from} at ${folder('other')}\n`,
  );

  const again = await ace('workspace', 'create', 'other');

  assertEquals(again.stdout, `Workspace other already exists at ${folder('other')}\n`);

  const up = await ace('up', '-w', 'third');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(up.stdout.split('\n')[0], `Created workspace third on branch ace/third, ${from}.`);

  const json = await ace('up', '-w', 'fourth', '--json');
  const { created: made, branch, startCommit, startedFrom } = dataOf(json.stdout);

  assertEquals(
    { created: made, branch, startCommit, startedFrom },
    { created: true, ...start('ace/fourth') },
  );
});

Deno.test('a workspace of an existing branch says whether it was here or on origin', async () => {
  const { project, ace, folder, head } = await committedProject('ws-start-existing');
  const first = await head();

  await git(project, 'branch', 'ace/fix');
  await git(project, 'remote', 'add', 'origin', project);
  await git(project, 'update-ref', 'refs/remotes/origin/ace/far', first);
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'later');
  // A tag with the branch's name does not stand for the branch.
  await git(project, 'tag', 'ace/fix');

  const here = await ace('workspace', 'create', 'fix', '--json');

  assertEquals(here.code, 0, here.stdout);
  assertEquals(dataOf(here.stdout), {
    name: 'fix',
    workspaceRoot: folder('fix'),
    branch: 'ace/fix',
    startCommit: first,
    startedFrom: 'branch',
    created: true,
  });

  assertEquals(await git(folder('fix'), 'rev-parse', 'HEAD'), first);

  const far = await ace('up', '-w', 'far');

  assertEquals(far.code, 0, far.stdout);
  assertEquals(
    far.stdout.split('\n')[0],
    `Created workspace far on branch ace/far, from ${first.slice(0, 12)} (branch origin/ace/far).`,
  );

  await git(project, 'branch', 'ace/near', first);

  const near = await ace('workspace', 'create', 'near');

  assertEquals(
    near.stdout,
    `Created workspace near on branch ace/near, from ${first.slice(0, 12)} ` +
      `(branch ace/near here) at ${folder('near')}\n`,
  );
});

Deno.test('a workspace of declared repositories names no branch', async () => {
  const { base, project } = await createRepositoryProject('ws-start-declared');
  const runner = withRealGit(fakeStack().runner);
  const ace = (...args: string[]) => runAce({ args, cwd: project, runner });
  const folder = join(base, 'shop-workspaces', 'one');

  const created = await ace('workspace', 'create', 'one');

  assertEquals(created.stdout, `Created workspace one at ${folder}\n`);

  const json = await ace('workspace', 'create', 'two', '--json');

  assertEquals(dataOf(json.stdout), {
    name: 'two',
    workspaceRoot: join(base, 'shop-workspaces', 'two'),
    created: true,
  });

  const up = await ace('up', '-w', 'three');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(up.stdout.split('\n')[0], 'Created workspace three.');
});
