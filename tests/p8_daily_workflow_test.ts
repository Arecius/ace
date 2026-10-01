import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { join } from '@std/path';

import { runCli } from '@/cli/run.ts';
import type { ProcessRequest } from '@/infrastructure/process.ts';
import { type FakeDockerOptions, fakeDockerRunner } from './helpers/fake-docker.ts';

const testRoot = '/private/tmp/ace-tests';

// ── Fixture ──

// The project lives one level below the temp directory so workspaces and state sit outside it.
async function createFixture(projectId: string) {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'p8-daily-' }));

  const projectRoot = join(root, 'project');
  const stateDir = join(root, 'state');
  await Deno.mkdir(projectRoot);
  await Deno.mkdir(stateDir);

  const manifestPath = join(projectRoot, 'ace.yaml');

  await Deno.writeTextFile(
    manifestPath,
    [
      'schemaVersion: 1',
      `project: { id: ${projectId} }`,
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(
    join(projectRoot, 'compose.yaml'),
    ['services:', '  web:', '    image: nginx', '  worker:', '    image: nginx', ''].join('\n'),
  );

  return { root, projectId, projectRoot, stateDir, manifestPath };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

// ── CLI driver ──

type Run = {
  code: number;
  lines: string[];
  envelope: {
    operation: string;
    result: {
      success: boolean;
      errors?: string[];
      data?: {
        registered: boolean;
        setupCompleted: boolean;
        created: boolean;
        workspaceName: string;
        installationId: string;
        projectId: string;
        stackResult: { success: boolean };
      };
    };
    [key: string]: unknown;
  };
  requests: ProcessRequest[];
};

async function ace(
  fx: Fixture,
  args: string[],
  options: { cwd?: string } & FakeDockerOptions = {},
): Promise<Run> {
  const { cwd = fx.projectRoot, ...fake } = options;
  const requests: ProcessRequest[] = [];
  let output = '';

  const code = await runCli({
    args: [...args, '--json'],
    cwd,
    environment: {},
    stateDirectory: fx.stateDir,
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
    runner: fakeDockerRunner(fx.stateDir, requests, { projectId: fx.projectId, ...fake }),
  });

  const lines = output.split('\n').filter(Boolean);

  return { code, lines, envelope: JSON.parse(lines[0]), requests };
}

function describe(run: Run): string {
  return JSON.stringify({
    code: run.code,
    envelope: run.envelope,
    argv: run.requests.map((request) => `${request.executable} ${request.argv.join(' ')}`),
  });
}

type RegistryFile = {
  installations: Record<string, { id: string; projectId: string; primaryRoot: string }>;
  workspaces: Record<
    string,
    {
      id: string;
      name: string;
      installationId: string;
      root: string;
      composeProject: string;
      selectedServices: string[];
      state: string;
    }
  >;
  reservations: unknown[];
};

async function readRegistry(fx: Fixture): Promise<RegistryFile> {
  return JSON.parse(await Deno.readTextFile(join(fx.stateDir, 'registry.json')));
}

function workspaceNamed(registry: RegistryFile, name: string) {
  const workspace = Object.values(registry.workspaces).find((entry) => entry.name === name);
  assert(workspace, `expected a workspace named '${name}'`);

  return workspace;
}

// Everything that names a workspace or selects what it runs; `up` legitimately rewrites the
// operation bookkeeping (`lastOperationId`, revision), so that is left out.
function identities(registry: RegistryFile) {
  return Object.values(registry.workspaces).map(
    ({ id, name, installationId, root, composeProject, selectedServices }) => ({
      id,
      name,
      installationId,
      root,
      composeProject,
      selectedServices,
    }),
  );
}

function composeUps(requests: ProcessRequest[]): ProcessRequest[] {
  return requests.filter((request) => request.argv[0] === 'compose' && request.argv.includes('up'));
}

// The exact Compose `up` a workspace must get: its own project name, directory and identity env.
function assertComposeUp(
  up: ProcessRequest,
  {
    fx,
    workspace,
    directory,
    roots,
  }: {
    fx: Fixture;
    workspace: RegistryFile['workspaces'][string];
    directory: string;
    roots: string[];
  },
) {
  assertEquals(up.executable, 'docker');

  assertEquals(up.argv, [
    'compose',
    '-f',
    join(directory, 'compose.yaml'),
    '--project-directory',
    directory,
    '--project-name',
    workspace.composeProject,
    '-f',
    join(fx.stateDir, 'overlays', `${workspace.id}.json`),
    'up',
    '-d',
    ...roots,
  ]);

  assertEquals(up.cwd, directory);

  assertEquals(
    {
      ACE_PROJECT_ID: up.env?.ACE_PROJECT_ID,
      ACE_INSTALLATION_ID: up.env?.ACE_INSTALLATION_ID,
      ACE_WORKSPACE_ID: up.env?.ACE_WORKSPACE_ID,
      ACE_WORKSPACE: up.env?.ACE_WORKSPACE,
      ACE_NAMESPACE: up.env?.ACE_NAMESPACE,
      ACE_WORKSPACE_ROOT: up.env?.ACE_WORKSPACE_ROOT,
    },
    {
      ACE_PROJECT_ID: fx.projectId,
      ACE_INSTALLATION_ID: workspace.installationId,
      ACE_WORKSPACE_ID: workspace.id,
      ACE_WORKSPACE: workspace.name,
      ACE_NAMESPACE: workspace.composeProject,
      ACE_WORKSPACE_ROOT: workspace.root,
    },
  );
}

async function listing(path: string): Promise<string[]> {
  const names: string[] = [];

  for await (const entry of Deno.readDir(path)) {
    names.push(entry.name);
  }

  return names.sort();
}

// ── Plain `ace up` ──

Deno.test(
  'P8 fresh unregistered checkout: plain up registers, provisions default, starts it',
  async () => {
    const fx = await createFixture('p8-fresh');

    try {
      const run = await ace(fx, ['up']);
      const context = describe(run);

      assertEquals(run.code, 0, context);
      assertEquals(run.lines.length, 1, 'exactly one JSON envelope');
      assertEquals(run.envelope.schemaVersion, 1);
      assertEquals(run.envelope.operation, 'CLI.Up');
      assertEquals(run.envelope.result.success, true, context);

      const registry = await readRegistry(fx);
      const installations = Object.values(registry.installations);
      const workspaces = Object.values(registry.workspaces);
      const defaultWorkspace = workspaceNamed(registry, 'default');

      assertEquals(installations.length, 1);
      assertEquals(installations[0].primaryRoot, fx.projectRoot);
      assertEquals(workspaces.length, 1);
      assertEquals(defaultWorkspace.root, fx.projectRoot);
      assertEquals(defaultWorkspace.state, 'ready');
      assertEquals(defaultWorkspace.selectedServices, ['web']);

      assertEquals(run.envelope.result.data, {
        registered: true,
        setupCompleted: true,
        created: true,
        workspaceName: 'default',
        installationId: installations[0].id,
        projectId: fx.projectId,
        stackResult: { success: true },
      });

      const ups = composeUps(run.requests);
      assertEquals(ups.length, 1, context);

      assertComposeUp(ups[0], {
        fx,
        workspace: defaultWorkspace,
        directory: fx.projectRoot,
        roots: ['web'],
      });

      // The primary checkout is used in place: no Git at all, no volume creation, no marker, and
      // nothing added to the source tree.
      assertEquals(
        run.requests.filter((request) => request.executable !== 'docker'),
        [],
        context,
      );

      assertEquals(
        run.requests.filter(
          (request) => request.argv[0] === 'volume' && request.argv[1] === 'create',
        ),
        [],
      );

      assertEquals(await listing(fx.projectRoot), ['ace.yaml', 'compose.yaml']);
      assertEquals(await listing(fx.root), ['project', 'state']);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('P8 registered checkout without a workspace: plain up creates default only', async () => {
  const fx = await createFixture('p8-registered');

  try {
    const registered = await ace(fx, ['project', 'register', fx.manifestPath]);
    assertEquals(registered.code, 0, describe(registered));

    const before = await readRegistry(fx);
    assertEquals(Object.keys(before.workspaces).length, 0);

    const run = await ace(fx, ['up']);
    const context = describe(run);

    assertEquals(run.code, 0, context);
    assertEquals(run.lines.length, 1);
    assertEquals(run.envelope.result.data?.registered, false, context);
    assertEquals(run.envelope.result.data?.created, true, context);
    assertEquals(run.envelope.result.data?.workspaceName, 'default');

    const registry = await readRegistry(fx);

    assertEquals(Object.keys(registry.installations), Object.keys(before.installations));
    assertEquals(Object.keys(registry.workspaces).length, 1);
    assertEquals(workspaceNamed(registry, 'default').root, fx.projectRoot);

    assertEquals(
      run.requests.filter((request) => request.executable !== 'docker'),
      [],
      context,
    );

    assertEquals(composeUps(run.requests).length, 1, context);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('P8 repeated plain up reuses installation, workspace and Compose identity', async () => {
  const fx = await createFixture('p8-repeat');

  try {
    const first = await ace(fx, ['up']);
    assertEquals(first.code, 0, describe(first));
    const afterFirst = await readRegistry(fx);

    // The second run comes from a subdirectory of the primary checkout.
    const subdirectory = join(fx.projectRoot, 'src', 'deep');
    await Deno.mkdir(subdirectory, { recursive: true });

    const second = await ace(fx, ['up'], { cwd: subdirectory });
    const context = describe(second);

    assertEquals(second.code, 0, context);
    assertEquals(second.lines.length, 1);
    assertEquals(second.envelope.result.data?.registered, false, context);
    assertEquals(second.envelope.result.data?.created, false, context);
    assertEquals(second.envelope.result.data?.workspaceName, 'default');
    assertEquals(
      second.envelope.result.data?.installationId,
      first.envelope.result.data?.installationId,
    );

    const afterSecond = await readRegistry(fx);

    // Same installation and workspace records, same ports: nothing was recreated.
    assertEquals(afterSecond.installations, afterFirst.installations);
    assertEquals(Object.keys(afterSecond.workspaces), Object.keys(afterFirst.workspaces));
    assertEquals(afterSecond.reservations, afterFirst.reservations);

    const defaultWorkspace = workspaceNamed(afterSecond, 'default');

    assertEquals(defaultWorkspace.id, workspaceNamed(afterFirst, 'default').id);
    assertEquals(
      defaultWorkspace.composeProject,
      workspaceNamed(afterFirst, 'default').composeProject,
    );

    assertEquals(defaultWorkspace.root, fx.projectRoot);

    const ups = composeUps(second.requests);
    assertEquals(ups.length, 1, context);

    assertComposeUp(ups[0], {
      fx,
      workspace: defaultWorkspace,
      directory: fx.projectRoot,
      roots: ['web'],
    });

    // Identical Compose invocation on both runs.
    assertEquals(ups[0], composeUps(first.requests)[0]);

    assertEquals(
      second.requests.filter((request) => request.executable !== 'docker'),
      [],
      context,
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'P8 neutral cwd: plain up fails project_required before any process or state write',
  async () => {
    const fx = await createFixture('p8-neutral');
    const neutral = join(fx.root, 'neutral');

    try {
      await Deno.mkdir(neutral);

      const run = await ace(fx, ['up'], { cwd: neutral });
      const context = describe(run);

      assertEquals(run.code, 2, context);
      assertEquals(run.lines.length, 1);
      assertEquals(run.envelope.operation, 'CLI.Up');
      assertEquals(run.envelope.result.success, false);
      assertEquals(run.envelope.result.errors, ['project_required']);
      assertEquals(run.requests, [], context);
      assertEquals(await listing(fx.stateDir), [], 'state directory must stay untouched');
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('P8 named workspace: up -w feature still creates an isolated workspace', async () => {
  const fx = await createFixture('p8-named');

  try {
    const first = await ace(fx, ['up']);
    assertEquals(first.code, 0, describe(first));

    const run = await ace(fx, ['up', '-w', 'feature']);
    const context = describe(run);

    assertEquals(run.code, 0, context);
    assertEquals(run.lines.length, 1);
    assertEquals(run.envelope.result.data?.registered, false, context);
    assertEquals(run.envelope.result.data?.created, true, context);
    assertEquals(run.envelope.result.data?.workspaceName, 'feature');

    const registry = await readRegistry(fx);
    const feature = workspaceNamed(registry, 'feature');

    assertEquals(Object.keys(registry.workspaces).length, 2);
    assertEquals(workspaceNamed(registry, 'default').root, fx.projectRoot);
    assertEquals(feature.root, join(fx.root, 'p8-named-workspaces', 'feature'));
    assertNotEquals(feature.composeProject, workspaceNamed(registry, 'default').composeProject);

    const ups = composeUps(run.requests);
    assertEquals(ups.length, 1, context);
    assertEquals(ups[0].argv[ups[0].argv.indexOf('--project-name') + 1], feature.composeProject);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('P8 cwd inside a named workspace: plain up selects exactly that workspace', async () => {
  const fx = await createFixture('p8-cwd');

  try {
    assertEquals((await ace(fx, ['up'])).code, 0);
    assertEquals((await ace(fx, ['up', '-w', 'feature'])).code, 0);

    const before = await readRegistry(fx);
    const feature = workspaceNamed(before, 'feature');

    const run = await ace(fx, ['up'], { cwd: feature.root });
    const context = describe(run);

    assertEquals(run.code, 0, context);
    assertEquals(run.lines.length, 1);
    assertEquals(run.envelope.result.data?.registered, false, context);
    assertEquals(run.envelope.result.data?.created, false, context);
    assertEquals(run.envelope.result.data?.workspaceName, 'feature');

    const after = await readRegistry(fx);

    assertEquals(identities(after), identities(before));
    assertEquals(after.installations, before.installations);
    assertEquals(after.reservations, before.reservations);

    const ups = composeUps(run.requests);
    assertEquals(ups.length, 1, context);

    assertComposeUp(ups[0], { fx, workspace: feature, directory: feature.root, roots: ['web'] });
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('P8 positional services reach Compose without mutating selectedServices', async () => {
  const fx = await createFixture('p8-positional');
  const fake = { services: ['web', 'worker'] };

  try {
    const first = await ace(fx, ['up'], fake);
    assertEquals(first.code, 0, describe(first));

    const before = await readRegistry(fx);
    assertEquals(workspaceNamed(before, 'default').selectedServices, ['web']);

    const run = await ace(fx, ['up', 'worker'], fake);
    const context = describe(run);

    assertEquals(run.code, 0, context);
    assertEquals(run.lines.length, 1);
    assertEquals(run.envelope.result.data?.created, false, context);

    const ups = composeUps(run.requests);
    assertEquals(ups.length, 1, context);

    assertComposeUp(ups[0], {
      fx,
      workspace: workspaceNamed(before, 'default'),
      directory: fx.projectRoot,
      roots: ['worker'],
    });

    const after = await readRegistry(fx);

    assertEquals(workspaceNamed(after, 'default').selectedServices, ['web']);
    assertEquals(identities(after), identities(before));
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'P8 positional services on the first plain up do not become the saved selection',
  async () => {
    const fx = await createFixture('p8-first-positional');

    try {
      const run = await ace(fx, ['up', 'worker'], { services: ['web', 'worker'] });
      const context = describe(run);

      assertEquals(run.code, 0, context);
      assertEquals(run.envelope.result.data?.created, true, context);

      const registry = await readRegistry(fx);
      const defaultWorkspace = workspaceNamed(registry, 'default');

      assertEquals(defaultWorkspace.selectedServices, ['web']);

      assertComposeUp(composeUps(run.requests)[0], {
        fx,
        workspace: defaultWorkspace,
        directory: fx.projectRoot,
        roots: ['worker'],
      });
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('P8 plain up refuses --root: the default workspace is the primary checkout', async () => {
  const fx = await createFixture('p8-root');

  try {
    const run = await ace(fx, ['up', '--root', join(fx.root, 'elsewhere')]);

    assertEquals(run.code, 2, describe(run));
    assertEquals(run.envelope.result.errors?.[0], 'arguments_invalid');
    assertEquals(run.requests, []);
    assertEquals(await listing(fx.stateDir), []);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'P8 stack failure on plain up reaches the top level and keeps the workspace',
  async () => {
    const fx = await createFixture('p8-failure');

    try {
      const run = await ace(fx, ['up'], { failCompose: 'up' });
      const context = describe(run);

      assertNotEquals(run.code, 0, context);
      assertEquals(run.lines.length, 1);
      assertEquals(run.envelope.result.success, false, context);
      assert((run.envelope.result.errors ?? []).length > 0, context);
      assertEquals(composeUps(run.requests).length, 1, context);

      // The registered installation and default workspace survive for the next attempt.
      const registry = await readRegistry(fx);
      assertEquals(Object.keys(registry.installations).length, 1);
      assertEquals(workspaceNamed(registry, 'default').root, fx.projectRoot);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('P8 help: lists the up command', async () => {
  let output = '';

  await runCli({
    args: ['help'],
    cwd: testRoot,
    environment: {},
    stateDirectory: join(testRoot, 'unused-state'),
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
  });

  assert(output.includes('ace up [-w <workspace>]'), 'help should mention ace up');
});
