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
function dockerRunner(): ProcessRunner {
  const real = createProcessRunner();

  return {
    async run(request: ProcessRequest) {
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
      `project: { id: ${overrides?.projectId ?? 'p7-fixture'} }`,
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

// Runs the CLI with --json and returns { code, envelope }.
async function runUp(
  args: string[],
  options?: { cwd?: string; stateDir?: string },
): Promise<{ code: number; envelope: Record<string, unknown> }> {
  const cwd = options?.cwd ?? testRoot;
  const stateDir = options?.stateDir ?? join(cwd, 'state');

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
    runner: dockerRunner(),
  });

  const lines = output.split('\n').filter(Boolean);
  const envelope = lines.length > 0 ? JSON.parse(lines[0]) : null;

  return { code, envelope: envelope ?? { result: fail('no_output') } };
}

// --- P7 stack failure injection tests ---

/** CWD determines the project: the same workspace name exists under two projects. */
Deno.test('p7: cwd determines which project owns a repeated workspace name', async () => {
  const fixtureA = await createFixture({ projectId: 'p7-explicit-repeat-a' });
  const fixtureB = await createFixture({ projectId: 'p7-explicit-repeat-b' });

  try {
    const stateDir = join(fixtureA.root, 'state');

    for (const fixture of [fixtureA, fixtureB]) {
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

    const registry = JSON.parse(await Deno.readTextFile(join(stateDir, 'registry.json'))) as {
      installations: Record<string, { id: string; projectId: string }>;
      workspaces: Record<string, unknown>;
    };

    const installations = Object.values(registry.installations);
    const installationA = installations.find((entry) => entry.projectId === 'p7-explicit-repeat-a');
    const installationB = installations.find((entry) => entry.projectId === 'p7-explicit-repeat-b');

    assert(installationA && installationB, 'both projects must be registered');

    const workspaceFor = (installationId: string, fixture: { root: string }, id: string) => ({
      id,
      installationId,
      name: 'explicit-repeat-ws',
      root: join(fixture.root, 'workspaces', 'explicit-repeat-ws'),
      composeProject: `test-${id.slice(-4)}`,
      selectedServices: ['web'],
      profiles: [],
      repositories: {},
      definitionHash: 'sha256:fixture',
      state: 'ready' as const,
      resources: [],
      activeOperationId: null,
      lastOperationId: null,
    });

    const idA = '00000000-0000-4000-8000-00000000000a';
    const idB = '00000000-0000-4000-8000-00000000000b';

    for (const fixture of [fixtureA, fixtureB]) {
      // A named workspace resolves its definition from its own checkout.
      const checkout = join(fixture.root, 'workspaces', 'explicit-repeat-ws');

      await Deno.mkdir(checkout, { recursive: true });
      await Deno.copyFile(fixture.manifestPath, join(checkout, 'ace.yaml'));
      await Deno.copyFile(join(fixture.root, 'compose.yaml'), join(checkout, 'compose.yaml'));
    }

    registry.workspaces = {
      [idA]: workspaceFor(installationA.id, fixtureA, idA),
      [idB]: workspaceFor(installationB.id, fixtureB, idB),
    };

    await Deno.writeTextFile(join(stateDir, 'registry.json'), JSON.stringify(registry));

    const { code, envelope } = await runUp(['up', '-w', 'explicit-repeat-ws', '--json'], {
      cwd: fixtureA.root,
      stateDir,
    });

    // The fake Docker reports a container for any inspect, so the conflict names the compose
    // project Up tried to start: workspace A's (`…000a`), never workspace B's (`…000b`).
    assertEquals(code, 3);
    assertEquals(envelope.operation, 'CLI.Up');
    assertEquals(envelope.result, {
      success: false,
      errors: ['foreign_resource_conflict:container:test-000a-web-1'],
    });
  } finally {
    await Deno.remove(fixtureA.root, { recursive: true });
    await Deno.remove(fixtureB.root, { recursive: true });
  }
});
