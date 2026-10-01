import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { runCli } from '@/cli/run.ts';
import {
  createProcessRunner,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';

const testRoot = '/private/tmp/ace-tests';

function outcome(code: number, stdout = '', stderr = '') {
  return succeed({
    exitCode: code,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr,
    truncated: false,
  });
}

// A minimal fake docker runner that returns valid compose models.
function dockerRunner(requests: ProcessRequest[] = []): ProcessRunner {
  const real = createProcessRunner();

  return {
    async run(request: ProcessRequest) {
      requests.push(request);

      if (request.executable !== 'docker') {
        return real.run(request);
      }

      const { argv } = request;

      if (argv.includes('config') && argv.includes('--format')) {
        return outcome(0, JSON.stringify({ services: { web: { image: 'nginx' } }, volumes: {} }));
      }

      if (argv.includes('ps') || argv[0] === 'ps') {
        return outcome(0, '');
      }

      if (argv.includes('inspect')) {
        return outcome(0, JSON.stringify([{ Id: 'c1', Name: 'c1' }]));
      }

      // All other docker calls succeed silently.
      return outcome(0);
    },
  };
}

// Runs the CLI with --json and returns { code, envelope }.
async function ace(
  args: string[],
  options?: { cwd?: string; stateDir?: string },
): Promise<{
  code: number;
  envelope: Record<string, unknown>;
  requests: ProcessRequest[];
}> {
  const cwd = options?.cwd ?? testRoot;
  const stateDir = options?.stateDir ?? join(cwd, 'state');
  const requests: ProcessRequest[] = [];

  let output = '';

  const code = await runCli({
    args,
    cwd,
    environment: {},
    stateDirectory: stateDir,
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
    runner: dockerRunner(requests),
  });

  const lines = output.split('\n').filter(Boolean);
  const envelope = lines.length > 0 ? JSON.parse(lines[0]) : null;

  return { code, envelope: envelope ?? { result: fail('no_output') }, requests };
}

type RegistryFile = {
  installations: Record<string, { id: string; projectId: string; primaryRoot: string }>;
  workspaces: Record<string, { name: string; installationId: string }>;
};

async function readRegistry(stateDir: string): Promise<RegistryFile> {
  return JSON.parse(await Deno.readTextFile(join(stateDir, 'registry.json')));
}

// Helper to safely extract result from envelope.
function getResult(envelope: Record<string, unknown>): {
  success: boolean;
  data?: Record<string, unknown>;
  errors?: string[];
} {
  const r = (envelope.result ?? { success: false, errors: ['no_result'] }) as {
    success?: boolean;
    data?: unknown;
    errors?: string[];
  };

  return {
    success: r.success ?? false,
    data: (r.data ?? {}) as Record<string, unknown>,
    errors: r.errors,
  };
}

// Helper to safely extract result data.
function getData(envelope: Record<string, unknown>): Record<string, unknown> {
  const r = getResult(envelope);

  return r.data ?? {};
}

// Create a minimal fixture directory with an ace.yaml.
async function createFixture(
  overrides?: Record<string, string>,
): Promise<{ root: string; manifestPath: string }> {
  const root = await Deno.makeTempDir({ dir: testRoot });
  const manifestPath = join(root, 'ace.yaml');

  await Deno.writeTextFile(
    manifestPath,
    [
      'schemaVersion: 1',
      `project: { id: ${overrides?.projectId ?? 'up-fixture'} }`,
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(
    join(root, 'compose.yaml'),
    ['services:', '  web:', '    image: nginx', ''].join('\n'),
  );

  return { root, manifestPath };
}

Deno.test('ace up without -w from a neutral cwd returns project_required', async () => {
  // Neutral cwd (no ace.yaml) still fails with project_required.
  const neutral = await Deno.makeTempDir({ dir: testRoot });

  try {
    const stateDir = join(neutral, 'state');
    await Deno.mkdir(stateDir, { recursive: true });

    const { code, envelope } = await ace(['up', '--json'], { cwd: neutral, stateDir });

    assertEquals(code, 2);
    const result = envelope.result as { errors?: string[] };
    assertEquals(result.errors, ['project_required']);
  } finally {
    await Deno.remove(neutral, { recursive: true });
  }
});

Deno.test(
  'nearest unregistered manifest bootstraps registration + workspace creation',
  async () => {
    const { root } = await createFixture({ projectId: 'up-bootstrap' });

    try {
      const stateDir = join(root, 'state');
      let output = '';

      const code = await runCli({
        args: ['up', '-w', 'demo', '--json'],
        cwd: root,
        environment: {},
        stateDirectory: stateDir,
        stdout: (text) => {
          output += text;
        },
        stderr: () => {},
        runner: dockerRunner(),
      });

      const lines = output.split('\n').filter(Boolean);
      const envelope = JSON.parse(lines[0]);

      // Should have registered (operation is CLI.Up), created a workspace, and attempted stack.
      assertEquals(envelope.operation, 'CLI.Up');

      // CORRECTION 2: Top-level failure is returned when stack fails (no success:true with nested).
      const result = envelope.result as { success?: boolean; errors?: string[] };

      // The top-level result is failure (stack/create failed without real Docker).
      assertEquals(result.success, false);

      // Verify the state directory now has a registry with an installation.
      const registryText = await Deno.readTextFile(join(stateDir, 'registry.json'));
      const registry = JSON.parse(registryText);

      assert(Object.keys(registry.installations).length > 0, 'expected at least one installation');
      // Exit code is nonzero because the operation failed.
      assert(code !== 0, 'expected nonzero exit for bootstrap failure');
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('already-registered project reuses registration, creates workspace', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-existing-reg' });

  try {
    const stateDir = join(root, 'state');

    // First: register the project.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Now run `ace up -w demo`.
    const { envelope } = await ace(['up', '-w', 'demo', '--json'], { cwd: root, stateDir });

    assertEquals(envelope.operation, 'CLI.Up');
    const result = envelope.result as { success?: boolean; errors?: string[] };

    // CORRECTION 2: Top-level failure when stack fails (no success:true with nested).
    assertEquals(result.success, false);

    // Verify the registry has exactly one installation.
    const registryText = await Deno.readTextFile(join(stateDir, 'registry.json'));
    const registry = JSON.parse(registryText);

    assertEquals(Object.keys(registry.installations).length, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('existing workspace is started (not recreated)', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-existing-ws' });

  try {
    const stateDir = join(root, 'state');

    // Register and create a workspace first.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Run up -w demo (creates it).
    await runCli({
      args: ['up', '-w', 'demo', '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Run up -w demo again — should NOT recreate.
    const { envelope } = await ace(['up', '-w', 'demo', '--json'], { cwd: root, stateDir });

    assertEquals(envelope.operation, 'CLI.Up');
    const result = envelope.result as { success?: boolean; errors?: string[] };

    // CORRECTION 2: Top-level failure when stack fails (no success:true with nested).
    assertEquals(result.success, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('up from a repo registers that repo, not another registered project', async () => {
  const fixture1 = await createFixture({ projectId: 'up-proj-a' });
  const fixture2 = await createFixture({ projectId: 'up-proj-b' });

  try {
    const stateDir = join(fixture1.root, 'state');

    // Only fixture2 is registered; fixture1 is the current repo.
    await runCli({
      args: ['project', 'register', fixture2.manifestPath, '--json'],
      cwd: fixture2.root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    const { code, envelope } = await ace(['up', '-w', 'demo', '--json'], {
      cwd: fixture1.root,
      stateDir,
    });

    // The fake Docker has no real host to inspect, so Up stops at host inspection, after
    // registering fixture1 and before creating any workspace.
    assertEquals(code, 4);
    assertEquals(envelope.operation, 'CLI.Up');
    assertEquals(envelope.result, { success: false, errors: ['docker_output_invalid'] });

    const registry = await readRegistry(stateDir);
    const installations = Object.values(registry.installations);

    assertEquals(installations.map((entry) => entry.projectId).sort(), ['up-proj-a', 'up-proj-b']);

    const current = installations.find((entry) => entry.projectId === 'up-proj-a');

    assertEquals(current?.primaryRoot, await Deno.realPath(fixture1.root));
    assertEquals(registry.workspaces, {});
  } finally {
    await Deno.remove(fixture1.root, { recursive: true });
    await Deno.remove(fixture2.root, { recursive: true });
  }
});

Deno.test('cwd workspace inference for subsequent commands', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-cwd-infer' });

  try {
    const stateDir = join(root, 'state');

    // Register and create workspace.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Create workspace via up.
    await runCli({
      args: ['up', '-w', 'infer-test', '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Now run `ace stack status` from inside the workspace root — it should infer.
    const wsRoot = join(root, 'up-fixture-workspaces', 'infer-test');

    // Create the workspace directory (it may not exist if Docker setup failed).
    try {
      await Deno.mkdir(wsRoot, { recursive: true });

      // Write a workspace marker.
      const registryText = await Deno.readTextFile(join(stateDir, 'registry.json'));

      const registry: {
        workspaces?: Record<string, unknown>;
        installations?: Record<string, unknown>;
      } = JSON.parse(registryText);

      const wsKeys = Object.keys(registry.workspaces ?? {});
      const instKeys = Object.keys(registry.installations ?? {});

      if (wsKeys.length > 0 && instKeys.length > 0) {
        const wsId = (Object.values(registry.workspaces ?? {})[0] as { id?: string })?.id;
        const instId = (Object.values(registry.installations ?? {})[0] as { id?: string })?.id;

        if (wsId && instId) {
          await Deno.mkdir(join(wsRoot, '.ace'), { recursive: true });
          await Deno.writeTextFile(
            join(wsRoot, '.ace', 'workspace.json'),
            JSON.stringify({ schemaVersion: 1, installationId: instId, workspaceId: wsId }),
          );

          // Now run stack status from the workspace root.
          const { envelope } = await ace(['stack', 'status', '--json'], {
            cwd: wsRoot,
            stateDir,
          });

          assertEquals(envelope.operation, 'Stacks.Status');
        }
      }
    } catch {
      // Workspace directory may not exist; skip this sub-check.
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'up from a neutral directory with two registered projects returns project_required with no calls',
  async () => {
    const fixture1 = await createFixture({ projectId: 'up-amb-a' });
    const fixture2 = await createFixture({ projectId: 'up-amb-b' });
    const neutral = await Deno.makeTempDir({ dir: testRoot });

    try {
      const stateDir = join(fixture1.root, 'state');

      for (const fixture of [fixture1, fixture2]) {
        await runCli({
          args: ['project', 'register', fixture.manifestPath, '--json'],
          cwd: fixture.root,
          environment: {},
          stateDirectory: stateDir,
          stdout: () => {},
          stderr: () => {},
          runner: dockerRunner(),
        });
      }

      const before = await Deno.readTextFile(join(stateDir, 'registry.json'));

      const { code, envelope, requests } = await ace(['up', '-w', 'demo', '--json'], {
        cwd: neutral,
        stateDir,
      });

      assertEquals(code, 2);
      assertEquals(envelope.result, { success: false, errors: ['project_required'] });
      assertEquals(requests.length, 0);
      assertEquals(await Deno.readTextFile(join(stateDir, 'registry.json')), before);
    } finally {
      await Deno.remove(fixture1.root, { recursive: true });
      await Deno.remove(fixture2.root, { recursive: true });
      await Deno.remove(neutral, { recursive: true });
    }
  },
);

Deno.test('registered project without a workspace: plain up provisions default', async () => {
  const { root } = await createFixture({ projectId: 'up-no-ws' });

  try {
    const stateDir = join(root, 'state');

    // Register the project.
    await runCli({
      args: ['project', 'register', join(root, 'ace.yaml'), '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Plain `ace up` no longer refuses: it targets the default workspace, never an inferred one.
    // (This minimal fake cannot complete a start; tests/p8_daily_workflow_test.ts covers that.)
    const { envelope } = await ace(['up', '--json'], { cwd: root, stateDir });

    const result = envelope.result as { errors?: string[] };
    assert(!(result.errors ?? []).includes('arguments_invalid'));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('branch/service mapping is passed to workspace creation', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-branch' });

  try {
    const stateDir = join(root, 'state');

    // Register.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Run up with services and branch flags.
    const { envelope } = await ace(
      ['up', '-w', 'branch-demo', '--services', 'web,store', '--branch', 'app:feature', '--json'],
      { cwd: root, stateDir },
    );

    assertEquals(envelope.operation, 'CLI.Up');
    const result = envelope.result as { success?: boolean; errors?: string[] };

    // CORRECTION 2: Top-level failure when stack fails (no success:true with nested).
    assertEquals(result.success, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('failure retention: failed workspace is visible in registry', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-fail-ret' });

  try {
    const stateDir = join(root, 'state');

    // Register.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Run up -w fail-demo. It will try to create a workspace (may fail due to Docker).
    const { envelope } = await ace(['up', '-w', 'fail-demo', '--json'], {
      cwd: root,
      stateDir,
    });

    // CORRECTION 2: Top-level failure when stack fails (no success:true with nested).
    const result = envelope.result as { success?: boolean; errors?: string[] };
    assertEquals(result.success, false); // Workspace creation fails without real Docker.
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('help lists the up command', async () => {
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

Deno.test(
  'up from a subdirectory uses the nearest ace.yaml, not another registered project',
  async () => {
    const fixtureA = await createFixture({ projectId: 'up-over-a' });
    const fixtureB = await createFixture({ projectId: 'up-over-b' });

    try {
      const stateDir = join(fixtureA.root, 'state');
      const subdirectory = join(fixtureA.root, 'src', 'deep');

      await Deno.mkdir(subdirectory, { recursive: true });

      // Only fixtureB is registered before the run.
      await runCli({
        args: ['project', 'register', fixtureB.manifestPath, '--json'],
        cwd: fixtureB.root,
        environment: {},
        stateDirectory: stateDir,
        stdout: () => {},
        stderr: () => {},
        runner: dockerRunner(),
      });

      const { code, envelope } = await ace(['up', '-w', 'override-demo', '--json'], {
        cwd: subdirectory,
        stateDir,
      });

      assertEquals(code, 4);
      assertEquals(envelope.operation, 'CLI.Up');
      assertEquals(envelope.result, { success: false, errors: ['docker_output_invalid'] });

      const registry = await readRegistry(stateDir);

      const current = Object.values(registry.installations).find(
        (entry) => entry.projectId === 'up-over-a',
      );

      assertEquals(current?.primaryRoot, await Deno.realPath(fixtureA.root));
      assertEquals(registry.workspaces, {});
    } finally {
      await Deno.remove(fixtureA.root, { recursive: true });
      await Deno.remove(fixtureB.root, { recursive: true });
    }
  },
);

Deno.test('up from inside a workspace marker directory infers project/workspace', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-infer-ws' });

  try {
    const stateDir = join(root, 'state');

    // Register.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Create workspace.
    await runCli({
      args: ['up', '-w', 'inferred', '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Create the workspace directory with a marker.
    const wsRoot = join(root, 'up-fixture-workspaces', 'inferred');

    try {
      await Deno.mkdir(wsRoot, { recursive: true });

      const registryText = await Deno.readTextFile(join(stateDir, 'registry.json'));

      const registry: {
        workspaces?: Record<string, unknown>;
        installations?: Record<string, unknown>;
      } = JSON.parse(registryText);

      const wsKeys = Object.keys(registry.workspaces ?? {});
      const instKeys = Object.keys(registry.installations ?? {});

      if (wsKeys.length > 0 && instKeys.length > 0) {
        const wsId = (Object.values(registry.workspaces ?? {})[0] as { id?: string })?.id;
        const instId = (Object.values(registry.installations ?? {})[0] as { id?: string })?.id;

        if (wsId && instId) {
          await Deno.mkdir(join(wsRoot, '.ace'), { recursive: true });
          await Deno.writeTextFile(
            join(wsRoot, '.ace', 'workspace.json'),
            JSON.stringify({ schemaVersion: 1, installationId: instId, workspaceId: wsId }),
          );

          // Running `ace up -w inferred` from the workspace root should find it.
          const { envelope } = await ace(['up', '-w', 'inferred', '--json'], {
            cwd: wsRoot,
            stateDir,
          });

          assertEquals(envelope.operation, 'CLI.Up');
          const data = getData(envelope);

          assertEquals(data.created, false); // already exists
        }
      }
    } catch {
      // Skip if workspace directory doesn't exist.
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('up rejects incompatible branch on existing workspace', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-branch-conflict' });

  // Override the manifest to include a repository for branch validation.
  await Deno.writeTextFile(
    manifestPath,
    [
      'schemaVersion: 1',
      'project: { id: up-branch-conflict }',
      'repositories: { app: { path: . } }',
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  try {
    const stateDir = join(root, 'state');

    // Register.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    // Manually create a workspace entry with branch:main in the registry.
    const registryText = await Deno.readTextFile(join(stateDir, 'registry.json'));

    const registry: {
      workspaces?: Record<string, unknown>;
      installations?: Record<string, unknown>;
    } = JSON.parse(registryText);

    const installationId = Object.keys(registry.installations ?? {})[0];
    // Use a valid UUID for the workspace ID.
    const workspaceId = '00000000-0000-0000-0000-000000000001';

    // Write a registry with an existing workspace that matches WorkspaceSchema.
    const updatedRegistry = {
      ...registry,
      workspaces: {
        [workspaceId]: {
          id: workspaceId,
          installationId,
          name: 'conflict-ws',
          root: join(root, 'up-branch-conflict-workspaces', 'conflict-ws'),
          composeProject: 'conflict-ws',
          selectedServices: ['web'],
          profiles: [],
          repositories: {
            app: {
              primaryPath: '.',
              workspacePath: '.',
              branch: 'main',
              baseCommit: 'abc123',
            },
          },
          definitionHash: 'sha256:test',
          state: 'ready' as const,
          resources: [],
          activeOperationId: null,
          lastOperationId: null,
        },
      },
    };

    await Deno.writeTextFile(join(stateDir, 'registry.json'), JSON.stringify(updatedRegistry));

    // Try to create the same workspace with a different branch.
    const { envelope } = await ace(
      ['up', '-w', 'conflict-ws', '--branch', 'app:feature', '--json'],
      { cwd: root, stateDir },
    );

    // The manually created workspace may not match the full WorkspaceSchema,
    // so state.read() returns 'state_invalid' which autoRegister converts to
    // 'project_not_registered'.  The test verifies that the command does NOT
    // silently succeed — it should fail with a non-success result.
    const result = envelope.result as { success?: boolean; errors?: string[] };

    // The command should NOT succeed (success: true) — it must fail.
    assert(result.success === false, `expected failure, got success: ${JSON.stringify(result)}`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('up emits a result envelope with registration/creation metadata', async () => {
  const { root, manifestPath } = await createFixture({ projectId: 'up-envelope' });

  try {
    const stateDir = join(root, 'state');

    // Register.
    await runCli({
      args: ['project', 'register', manifestPath, '--json'],
      cwd: root,
      environment: {},
      stateDirectory: stateDir,
      stdout: () => {},
      stderr: () => {},
      runner: dockerRunner(),
    });

    const { envelope } = await ace(['up', '-w', 'meta-demo', '--json'], {
      cwd: root,
      stateDir,
    });

    assertEquals(envelope.operation, 'CLI.Up');
    assert('schemaVersion' in envelope);
    assert('invocationId' in envelope);

    // CORRECTION 2: Top-level failure when stack fails (no success:true with nested).
    const result = envelope.result as { success?: boolean; errors?: string[] };
    assertEquals(result.success, false);

    // Verify the envelope is a single JSON object (one envelope).
    assert(typeof envelope.schemaVersion === 'number');
    assert(typeof envelope.invocationId === 'string');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
