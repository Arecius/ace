import { assertEquals } from '@std/assert';
import { join } from '@std/path';

import { runCli } from '@/cli/run.ts';
import type { ProcessRequest } from '@/infrastructure/process.ts';
import { type FakeDockerOptions, fakeDockerRunner } from './helpers/fake-docker.ts';

const testRoot = '/private/tmp/ace-tests';

// ── Fake Docker adapter ──

async function createFixture() {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(
    await Deno.makeTempDir({ dir: testRoot, prefix: 'p7-up-fake-adapter-' }),
  );

  // The workspace root must not overlap the project root, so the project lives one level down.
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspaces', 'demo');
  await Deno.mkdir(projectRoot);

  const manifestPath = join(projectRoot, 'ace.yaml');

  await Deno.writeTextFile(
    manifestPath,
    [
      'schemaVersion: 1',
      'project: { id: fake-adapter-test }',
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(
    join(projectRoot, 'compose.yaml'),
    ['services:', '  web:', '    image: nginx', ''].join('\n'),
  );

  const stateDir = join(root, 'state');
  await Deno.mkdir(stateDir, { recursive: true });

  return { root, projectRoot, workspaceRoot, manifestPath, stateDir };
}

// ── Tests ──

type UpRun = {
  code: number;
  lines: string[];
  envelope: {
    result: {
      success?: boolean;
      errors?: string[];
      data?: { registered?: boolean; created?: boolean; workspaceName?: string };
    };
    [key: string]: unknown;
  };
  requests: ProcessRequest[];
};

type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function runUp(
  fx: Fixture,
  extra: string[],
  options: FakeDockerOptions = {},
): Promise<UpRun> {
  const requests: ProcessRequest[] = [];
  let output = '';

  const code = await runCli({
    args: ['up', '-w', 'demo', ...extra, '--json'],
    cwd: fx.projectRoot,
    // No ACE_PROJECT/ACE_WORKSPACE: the context comes from the cwd alone.
    environment: {},
    stateDirectory: fx.stateDir,
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
    runner: fakeDockerRunner(fx.stateDir, requests, options),
  });

  const lines = output.split('\n').filter(Boolean);

  return { code, lines, envelope: JSON.parse(lines[0]), requests };
}

function describe(run: UpRun): string {
  return JSON.stringify({
    envelope: run.envelope,
    argv: run.requests.map((r) => r.argv.join(' ')),
  });
}

function composeUps(requests: ProcessRequest[]): ProcessRequest[] {
  return requests.filter((request) => request.argv[0] === 'compose' && request.argv.includes('up'));
}

async function readRegistry(fx: Fixture) {
  return JSON.parse(await Deno.readTextFile(join(fx.stateDir, 'registry.json'))) as {
    installations: Record<string, unknown>;
    workspaces: Record<string, { id: string; name: string; state: string; root: string }>;
  };
}

Deno.test(
  'p7 fake-adapter: bootstrap ace up -w demo from an unregistered repo creates and starts it',
  async () => {
    const fx = await createFixture();

    try {
      const run = await runUp(fx, ['--root', fx.workspaceRoot]);
      const context = describe(run);

      assertEquals(run.code, 0, context);
      assertEquals(run.lines.length, 1, 'exactly one JSON envelope');
      assertEquals(run.envelope.schemaVersion, 1);
      assertEquals(run.envelope.operation, 'CLI.Up');
      assertEquals(run.envelope.result.success, true, context);
      assertEquals(run.envelope.result.data?.created, true);
      assertEquals(run.envelope.result.data?.registered, true);
      assertEquals(run.envelope.result.data?.workspaceName, 'demo');
      assertEquals(run.envelope.workspace, 'demo');

      const registry = await readRegistry(fx);
      const workspaces = Object.values(registry.workspaces);

      assertEquals(Object.keys(registry.installations).length, 1);
      assertEquals(workspaces.length, 1);
      assertEquals(workspaces[0].name, 'demo');
      assertEquals(workspaces[0].state, 'ready');
      assertEquals(workspaces[0].root, fx.workspaceRoot);

      assertEquals(composeUps(run.requests).length, 1);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'p7 fake-adapter: repeated ace up -w demo reuses the workspace without creating',
  async () => {
    const fx = await createFixture();

    try {
      const first = await runUp(fx, ['--root', fx.workspaceRoot]);

      assertEquals(first.code, 0, describe(first));
      assertEquals(first.envelope.result.data?.created, true);

      const before = await readRegistry(fx);
      const second = await runUp(fx, []);
      const context = describe(second);

      assertEquals(second.code, 0, context);
      assertEquals(second.lines.length, 1);
      assertEquals(second.envelope.result.success, true, context);
      assertEquals(second.envelope.result.data?.created, false);
      assertEquals(second.envelope.result.data?.registered, false);
      assertEquals(second.envelope.result.data?.workspaceName, 'demo');
      assertEquals(second.envelope.workspace, 'demo');

      // Same single workspace (same id), not a second creation.
      const after = await readRegistry(fx);

      assertEquals(Object.keys(after.workspaces), Object.keys(before.workspaces));
      assertEquals(Object.keys(after.installations), Object.keys(before.installations));

      // Reuse never inspects the Docker host (context, info, all-containers ps) to create.
      const hostCalls = second.requests.filter(
        (request) =>
          ['context', 'info'].includes(request.argv[0]) || request.argv.includes('--no-trunc'),
      );

      assertEquals(hostCalls.length, 0);
      assertEquals(composeUps(second.requests).length, 1);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

// ── Failures: exact exit code, exact errors, and what stays behind ──

Deno.test(
  'p7 fake-adapter: create failure leaves the project registered and no workspace',
  async () => {
    const fx = await createFixture();

    try {
      const run = await runUp(fx, ['--root', fx.workspaceRoot], { failCompose: 'config' });
      const context = describe(run);

      assertEquals(run.code, 4, context);
      assertEquals(run.envelope.result.success, false, context);
      assertEquals(run.envelope.result.errors, ['compose_failed'], context);

      const registry = await readRegistry(fx);

      assertEquals(Object.keys(registry.installations).length, 1);
      assertEquals(Object.keys(registry.workspaces), []);
      assertEquals(composeUps(run.requests).length, 0);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7 fake-adapter: stack failure after create keeps the ready workspace', async () => {
  const fx = await createFixture();

  try {
    const run = await runUp(fx, ['--root', fx.workspaceRoot], { failCompose: 'up' });
    const context = describe(run);

    assertEquals(run.code, 4, context);
    assertEquals(run.envelope.result.success, false, context);
    assertEquals(run.envelope.result.errors, ['compose_failed'], context);

    const workspaces = Object.values((await readRegistry(fx)).workspaces);

    assertEquals(
      workspaces.map((workspace) => [workspace.name, workspace.state]),
      [['demo', 'ready']],
    );

    assertEquals(composeUps(run.requests).length, 1);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7 fake-adapter: stack failure on a repeated up does not create again', async () => {
  const fx = await createFixture();

  try {
    const first = await runUp(fx, ['--root', fx.workspaceRoot]);

    assertEquals(first.code, 0, describe(first));

    const before = await readRegistry(fx);
    const second = await runUp(fx, [], { failCompose: 'up' });
    const context = describe(second);

    assertEquals(second.code, 4, context);
    assertEquals(second.envelope.operation, 'CLI.Up');
    assertEquals(second.envelope.result.errors, ['compose_failed'], context);
    assertEquals(Object.keys((await readRegistry(fx)).workspaces), Object.keys(before.workspaces));

    const hostCalls = second.requests.filter(
      (request) =>
        ['context', 'info'].includes(request.argv[0]) || request.argv.includes('--no-trunc'),
    );

    assertEquals(hostCalls.length, 0);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});
