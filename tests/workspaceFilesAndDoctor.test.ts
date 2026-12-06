import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { probeFreeOnAllInterfaces } from '@/stacks/operations/resolvePorts.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { bindsEverywhere } from './helpers/ports.ts';
import {
  createProject,
  createRepositoryProject,
  envelope,
  git,
  listTree,
  manifestText,
  runAce,
  symlink,
  withRealGit,
} from './helpers/derivedProject.ts';

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

// ── Ensure: a failed environment copy leaves no marker ────────────────────

Deno.test(
  'a failed environment copy leaves no marker and the next run finishes the workspace',
  async () => {
    const { base, project } = await createRepositoryProject('restored-env');

    await Deno.writeTextFile(
      join(project, 'ace.yaml'),
      manifestText([
        'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: seed.env, destination: .env, workspaceSource: example }] } }',
      ]).replace('repositories: { app: { path: ., baseRef: main } }\n', ''),
    );

    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'manifest');

    const runner = withRealGit(fakeStack().runner);
    const workspace = join(base, 'shop-workspaces', 'feature');

    const refused = await runAce({
      args: ['workspace', 'create', 'feature', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(envelope(refused.stdout).result.errors, [{ id: 'workspace_creation_failed' }]);
    assertEquals(await exists(join(workspace, '.ace', 'workspace.json')), false);
    assertEquals(await exists(join(workspace, '.env')), false);

    // The source appears in the branch the workspace is on; running the command again completes it.
    await Deno.writeTextFile(join(workspace, 'seed.env'), 'SEEDED=1\n');

    const finished = await runAce({
      args: ['workspace', 'create', 'feature', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(finished.code, 0, finished.stdout);
    assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'SEEDED=1\n');
    assertEquals(
      JSON.parse(await Deno.readTextFile(join(workspace, '.ace', 'workspace.json'))).workspace,
      'feature',
    );
  },
);

// ── Ensure: what a directory workspace takes along ────────────────────────

Deno.test('a project without repositories gets its definition files and nothing else', async () => {
  const { base, project } = await createProject('restored-dirws');

  await Deno.writeTextFile(join(project, 'private.txt'), 'not part of the definition');
  await Deno.mkdir(join(project, 'src'));
  await Deno.writeTextFile(join(project, 'src', 'main.ts'), 'export {};\n');

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0, stdout);

  const workspace = join(base, 'shop-workspaces', 'feature');
  const files = (await listTree(workspace)).map((path) => path.slice(workspace.length + 1));

  assertEquals(files, [
    '.ace',
    '.ace/.gitignore',
    '.ace/workspace.json',
    'ace.yaml',
    'compose.yaml',
  ]);
});

// ── a real UDP socket ─────────────────────────────────────────────────────

// A port is chosen by binding it: port 0 hands out one nobody holds on 127.0.0.1, and the test
// keeps that socket, so no program can take the port between the choice and the hold. The probe
// also checks `0.0.0.0` and `::`, where another program (a browser's QUIC socket, a sync daemon)
// may hold the same number. Then the scenario is not about the probe, and it is tried again on
// another port: `scenario` says so by returning false.
async function onOwnPort(scenario: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await scenario()) {
      return;
    }
  }

  throw new Error('no port stayed free on every interface after 20 tries');
}

Deno.test('the default probe sees a real UDP listener and leaves nothing bound', async () => {
  await onOwnPort(async () => {
    const listener = Deno.listenDatagram({ hostname: '127.0.0.1', port: 0, transport: 'udp' });
    const { port } = listener.addr as Deno.NetAddr;

    try {
      assertEquals(await probeFreeOnAllInterfaces(port, 'udp'), false);
    } finally {
      listener.close();
    }

    if (!bindsEverywhere(port, ['udp'])) {
      return false;
    }

    // Probing binds and releases: the port is free again, and nothing the probe opened still holds
    // it. Another program may take the number for a moment (the suite's own files run at once, and
    // a tunnel client opens UDP ports all the time): then another port is tried. A probe that kept
    // what it opened would do so on every port, and the twenty tries would end in the error.
    return (await probeFreeOnAllInterfaces(port, 'udp')) && bindsEverywhere(port, ['udp']);
  });
});

Deno.test('the default probe keeps tcp and udp apart for one port number', async () => {
  await onOwnPort(async () => {
    const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    const { port } = listener.addr as Deno.NetAddr;

    try {
      // The same number is held by another program for UDP: nothing to tell apart.
      if (!bindsEverywhere(port, ['udp'])) {
        return false;
      }

      assertEquals(await probeFreeOnAllInterfaces(port, 'tcp'), false);

      const udpFree = await probeFreeOnAllInterfaces(port, 'udp');

      // Another program held the number for UDP while the probe looked, even for a moment (the
      // suite's own files run at once): try another. A probe that took TCP for UDP would say so on
      // every port, and the twenty tries would end in the error.
      if (!udpFree) {
        return false;
      }
    } finally {
      listener.close();
    }

    if (!bindsEverywhere(port, ['tcp', 'udp'])) {
      return false;
    }

    // Once released the port is free for both, and the probe left nothing bound. Another program
    // may take the number at this moment too (the suite's own files listen on port 0 all the
    // time): then another port is tried. A probe that kept the port, or never saw it free, would
    // do so on every port, and the twenty tries would end in the error.
    return (await probeFreeOnAllInterfaces(port, 'tcp')) && bindsEverywhere(port, ['tcp', 'udp']);
  });
});

// ── doctor ────────────────────────────────────────────────────────────────

Deno.test('doctor reports a marker that names another workspace, project or checkout', async () => {
  const { base, project } = await createProject('restored-doctor');

  for (const name of ['alpha', 'beta', 'gamma']) {
    await runAce({ args: ['workspace', 'create', name], cwd: project, runner: fakeStack().runner });
  }

  const root = join(base, 'shop-workspaces');

  const rewrite = async (folder: string, change: Record<string, string>) => {
    const path = join(root, folder, '.ace', 'workspace.json');

    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...JSON.parse(await Deno.readTextFile(path)), ...change }),
    );
  };

  await rewrite('alpha', { workspace: 'beta' });
  await rewrite('beta', { project: 'other' });
  await rewrite('gamma', { primaryRoot: join(base, 'elsewhere') });

  const { code, stdout } = await runAce({
    args: ['doctor', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  const data = envelope(stdout).result.data as {
    project: { invalidMarkers: { folder: string; error: { id: string } }[] };
  };

  assertEquals(code, 0);
  assertEquals(
    [...data.project.invalidMarkers].sort((left, right) => left.folder.localeCompare(right.folder)),
    [
      { folder: join(root, 'alpha'), error: { id: 'workspace_marker_mismatch' } },
      { folder: join(root, 'beta'), error: { id: 'workspace_marker_mismatch' } },
      { folder: join(root, 'gamma'), error: { id: 'workspace_marker_mismatch' } },
    ],
  );
});

Deno.test('doctor with Docker down reports it and still reads the project', async () => {
  const { project } = await createProject('restored-doctor');
  const stack = fakeStack();

  const down: ProcessRunner = {
    run: (request: ProcessRequest) =>
      request.executable === 'docker'
        ? Promise.resolve(outcome({ exitCode: 1, stderr: 'Cannot connect to the Docker daemon' }))
        : stack.runner.run(request),
  };

  const { code, stdout } = await runAce({ args: ['doctor', '--json'], cwd: project, runner: down });

  const data = envelope(stdout).result.data as {
    tools: Record<string, { available: boolean; version: string | null; message: string | null }>;
    project: {
      id: string;
      manifest: { valid: boolean };
      workspaces: { name: string; isolation: unknown }[];
    };
  };

  assertEquals(code, 0);
  assertEquals(data.tools.docker, {
    available: false,
    version: null,
    message: 'Cannot connect to the Docker daemon',
  });

  assertEquals(data.tools.compose, {
    available: false,
    version: null,
    message: 'Cannot connect to the Docker daemon',
  });

  assertEquals(data.tools.git.available, true);
  assertEquals(data.project.id, 'shop');
  assertEquals(data.project.manifest.valid, true);
  assert(data.project.workspaces.length === 1);
  assertEquals(data.project.workspaces[0].name, 'default');
  assertEquals(data.project.workspaces[0].isolation !== 'ok', true);
});

Deno.test('doctor accepts a marker whose main checkout is reached through a symlink', async () => {
  const { base, project } = await createProject('symlinked-doctor');

  await runAce({
    args: ['workspace', 'create', 'alpha'],
    cwd: project,
    runner: fakeStack().runner,
  });

  // The project moved and its old path is now a link to it: the marker still names the old path.
  const moved = join(base, 'moved');
  await Deno.rename(project, moved);
  await symlink(moved, project);

  const { code, stdout } = await runAce({
    args: ['doctor', '--json'],
    cwd: join(base, 'shop-workspaces', 'alpha'),
    runner: fakeStack().runner,
  });

  const data = envelope(stdout).result.data as {
    project: { invalidMarkers: { folder: string; error: { id: string } }[] };
  };

  assertEquals(code, 0);
  assertEquals(data.project.invalidMarkers, []);
});
