import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';

import { fail, succeed } from '@/core/operation.ts';
import { runCli } from '@/cli/run.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { loadProject } from '@/projects/load.ts';
import { resolveOpener } from '@/stacks/operations/open.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const fixtureComposeProject = 'ace-p7-fixture-feature-abcd1234';

// ── Outcome helpers (reuse p7_contract_test pattern) ──

function outcome(overrides: Partial<ProcessOutcome> = {}): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

// ── Fixture helpers (reuse p7_contract_test fixture pattern) ──

const manifestYaml = `schemaVersion: 1
project:
  id: p7-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [web, store]
  endpoint: web
resources:
  volumes:
    records:
      scope: workspace
      persistent: true
      purpose: development
ports:
  web:
    service: web
    target: 80
    variable: ACE_PORT_WEB
endpoints:
  web:
    service: web
    port: web
    scheme: http
    path: /
`;

const composeYaml = `services:
  web:
    image: nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
    ports:
      - "127.0.0.1:\${ACE_PORT_WEB}:80"
  store:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    volumes:
      - records:/data
volumes:
  records: {}
`;

async function createFixture(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p7-${name}-` });
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspace');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(workspaceRoot, { recursive: true });
  await Deno.mkdir(stateDirectory, { recursive: true });

  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  // Named workspace resolves its definition from its own checkout.
  await Deno.writeTextFile(join(workspaceRoot, 'ace.yaml'), manifestYaml);
  await Deno.writeTextFile(join(workspaceRoot, 'compose.yaml'), composeYaml);

  const loaded = await loadProject(manifestPath);

  assert(loaded.success, `fixture manifest must load: ${JSON.stringify(loaded)}`);

  const project = loaded.data;

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'p7-fixture',
    primaryManifest: project.manifestPath,
    primaryRoot: project.root,
    registeredAt: new Date().toISOString(),
  };

  const composeProject = fixtureComposeProject;

  // A persisted ready workspace, typed against the registry schema so an invalid shape fails check.
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: installation.id,
    name: 'feature',
    root: workspaceRoot,
    composeProject,
    selectedServices: ['web', 'store'],
    profiles: [],
    repositories: {},
    definitionHash: project.hash,
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };

  const registry: Registry = {
    schemaVersion: 1,
    revision: 1,
    installations: { [installation.id]: installation },
    workspaces: { [workspace.id]: workspace },
    reservations: [
      {
        daemonId: 'daemon-p7',
        host: '127.0.0.1',
        port: 20100,
        protocol: 'tcp',
        workspaceId: workspace.id,
        key: 'web',
      },
    ],
  };

  await Deno.writeTextFile(join(stateDirectory, 'registry.json'), JSON.stringify(registry));

  return {
    root,
    stateDirectory,
    manifestPath,
    project,
    installation,
    workspace,
    composeProject,
  };
}

// ── Compose model (reuse p7_contract_test composeModel pattern) ──

function composeModel(composeProject: string) {
  return {
    services: {
      web: {
        image: 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236',
        ports: [{ target: 80, published: '20100', host_ip: '127.0.0.1', protocol: 'tcp' }],
      },
      store: {
        image: 'busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
        volumes: [{ type: 'volume', source: 'records', target: '/data' }],
      },
    },
    volumes: { records: { name: `${composeProject}_records` } },
    networks: { default: { name: `${composeProject}_default` } },
  };
}

// ── Fake runner that records requests and returns valid compose models ──

function makeFakeRunner(onRequest?: (request: ProcessRequest) => ProcessOutcome | null): {
  runner: ProcessRunner;
  requests: ProcessRequest[];
} {
  const requests: ProcessRequest[] = [];

  return {
    runner: {
      async run(request) {
        requests.push(request);

        const custom = onRequest?.(request);

        if (custom) {
          return succeed(custom as ProcessOutcome);
        }

        const { argv } = request;

        // Recognize compose config calls (used by prepare).
        if (argv[0] === 'compose' && argv.includes('config')) {
          return succeed(outcome({ stdout: JSON.stringify(composeModel(fixtureComposeProject)) }));
        }

        // All other docker/compose calls succeed silently.
        return succeed(outcome());
      },
    },
    get requests() {
      return requests;
    },
  };
}

// ── CLI helper (reuse p7_contract_test cli pattern) ──

const composeValueOptions = new Set([
  '-f',
  '--env-file',
  '--project-directory',
  '--project-name',
  '--profile',
]);

function composeTail(argv: string[]): string[] {
  let index = 1;

  while (index < argv.length && composeValueOptions.has(argv[index])) {
    index += 2;
  }

  return argv.slice(index);
}

const openers = ['/usr/bin/open', '/usr/bin/xdg-open'];

// Browser opener requests; any bare `open`/`xdg-open` name would bypass the absolute grant.
function isOpener(request: ProcessRequest): boolean {
  return openers.includes(request.executable) || /(^|\/)(xdg-)?open$/.test(request.executable);
}

// Compose lifecycle commands, excluding the read-only `config` calls that prepare the invocation.
function lifecycleCommands(requests: ProcessRequest[]): ProcessRequest[] {
  return requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');
}

async function cli(
  stateDirectory: string,
  args: string[],
  cwd = testRoot,
  resolvedRunner = makeFakeRunner(),
  signal = new AbortController().signal,
): Promise<{ code: number; stdout: string; requests: ProcessRequest[] }> {
  let stdout = '';

  const code = await runCli({
    args,
    cwd,
    environment: {},
    stateDirectory,
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    runner: resolvedRunner.runner,
    signal,
  });

  return { code, stdout, requests: resolvedRunner.requests };
}

// ── P7 Ergonomics Tests: Restart (single compose restart command) ──

Deno.test(
  'p7 ergonomics: restart issues exactly one `docker compose restart` command',
  async () => {
    const fx = await createFixture('restart-single-cmd');

    try {
      // The fixture already has a pre-populated registry with workspace 'feature'.
      const stateDir = join(fx.stateDirectory);

      // Now restart — no need to call project register or up since registry is pre-written.
      const { code, requests } = await cli(stateDir, ['restart', '-w', 'feature'], fx.project.root);

      assertEquals(code, 0);

      // Find all compose commands.
      const composeCmds = lifecycleCommands(requests);

      // There should be exactly 1 compose command (restart), not 3 (stop+rm+up).
      assertEquals(composeCmds.length, 1);
      assert(
        !requests.some(
          (r) => r.argv[0] === 'compose' && ['stop', 'rm', 'up'].includes(composeTail(r.argv)[0]),
        ),
        'restart must not recreate containers through stop/rm/up',
      );

      // The single command must be `restart`.
      const tail = composeTail(composeCmds[0].argv);

      assertEquals(tail[0], 'restart');

      // Verify project-name is set.
      const projectNameIdx = composeCmds[0].argv.indexOf('--project-name');

      assert(projectNameIdx >= 0, 'compose restart must include --project-name');
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7 ergonomics: restart with service selection passes services to compose', async () => {
  const fx = await createFixture('restart-svc-select');

  try {
    const stateDir = join(fx.stateDirectory);

    // Restart with specific service.
    const { requests } = await cli(stateDir, ['restart', 'web', '-w', 'feature'], fx.project.root);

    const composeCmds = lifecycleCommands(requests);

    assertEquals(composeCmds.length, 1);

    const tail = composeTail(composeCmds[0].argv);

    assertEquals(tail[0], 'restart');
    // Service name should follow restart.
    assertEquals(tail[1], 'web');

    // Verify cwd is the selected workspace's checkout, which carries its own definition.
    assertEquals(composeCmds[0].cwd, fx.workspace.root);

    // Verify env includes ACE_* variables.
    assert(composeCmds[0].env.ACE_PROJECT_ID, 'must include ACE_PROJECT_ID');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7 ergonomics: restart without services falls back to all declared', async () => {
  const fx = await createFixture('restart-all');

  try {
    const stateDir = join(fx.stateDirectory);

    // Restart without services — should restart all.
    const { requests } = await cli(stateDir, ['restart', '-w', 'feature'], fx.project.root);

    const composeCmds = lifecycleCommands(requests);

    assertEquals(composeCmds.length, 1);

    const tail = composeTail(composeCmds[0].argv);

    assertEquals(tail[0], 'restart');
    // No service names after restart — all declared services.
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ── P7 Ergonomics Tests: Start (foreground, stdin inherit) ──

Deno.test(
  'p7 ergonomics: start uses foreground up (no -d), stdin inherit, stream output',
  async () => {
    const fx = await createFixture('start-foreground');

    try {
      const stateDir = join(fx.stateDirectory);

      // Start without --json (human mode).
      const { requests } = await cli(stateDir, ['start', '-w', 'feature'], fx.project.root);

      const composeCmds = lifecycleCommands(requests);

      assertEquals(composeCmds.length, 1);
      const upCmd = composeCmds[0];

      // Must NOT include -d (foreground mode).
      assert(!upCmd.argv.includes('-d'), 'start must not use -d (foreground mode)');

      // Must use stream output.
      assertEquals(upCmd.output, 'stream', 'start must use stream output');

      // Must inherit stdin.
      assertEquals(upCmd.stdin, 'inherit', 'start must inherit stdin');

      // Attached mode runs until the child exits or is cancelled: no wall-clock deadline.
      assertEquals(upCmd.timeoutMs, null, 'start must not supply a timeout');

      // Verify project-name is set.
      const projectNameIdx = upCmd.argv.indexOf('--project-name');

      assert(projectNameIdx >= 0, 'compose commands must include --project-name');
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'p7 ergonomics: start foreground failure propagates exact exit code with details',
  async () => {
    const fx = await createFixture('start-fail');

    try {
      const stateDir = join(fx.stateDirectory);

      // Create a runner that makes compose up fail with exit code 1.
      const failingRunner = makeFakeRunner((request) => {
        if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'up') {
          return outcome({ exitCode: 1, stderr: 'compose up failed' });
        }

        return null;
      });

      const { code, stdout } = await cli(
        stateDir,
        ['start', '-w', 'feature', '--json'],
        fx.project.root,
        failingRunner,
      );

      // Should fail with nonzero exit.
      assert(code !== 0, 'start must not report success on failure');

      const envelope = JSON.parse(stdout);

      assertEquals(envelope.result.success, false);
      assert(
        envelope.result.errors?.includes('compose_failed'),
        `expected compose_failed, got: ${JSON.stringify(envelope.result.errors)}`,
      );

      // Verify details include exit code.
      const result = envelope.result as {
        success: boolean;
        errors?: string[];
        details?: { exitCode: number | null };
      };

      assert(result.details !== undefined, 'failure must include details');
      assertEquals(result.details?.exitCode, 1);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7 ergonomics: start cancellation propagates through ProcessRunner', async () => {
  const fx = await createFixture('start-cancel');

  try {
    const stateDir = join(fx.stateDirectory);

    // Create a runner that simulates cancellation.
    const cancelRunner = makeFakeRunner((request) => {
      if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'up') {
        return outcome({ cancelled: true, exitCode: null });
      }

      return null;
    });

    const { stdout } = await cli(
      stateDir,
      ['start', '-w', 'feature', '--json'],
      fx.project.root,
      cancelRunner,
    );

    const envelope = JSON.parse(stdout);

    assertEquals(envelope.result.success, false);
    assert(
      envelope.result.errors?.includes('operation_cancelled'),
      `expected operation_cancelled, got: ${JSON.stringify(envelope.result.errors)}`,
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7 ergonomics: attached start runs until the AbortSignal cancels it', async () => {
  const fx = await createFixture('start-abort');

  try {
    const controller = new AbortController();
    const fake = makeFakeRunner();
    const upRequests: ProcessRequest[] = [];

    // The attached `up` never exits on its own; only the caller's signal ends it.
    const attached: ProcessRunner = {
      run(request) {
        if (request.argv[0] !== 'compose' || composeTail(request.argv)[0] !== 'up') {
          return fake.runner.run(request);
        }

        upRequests.push(request);

        return new Promise((resolve) => {
          request.signal.addEventListener(
            'abort',
            () => resolve(succeed(outcome({ cancelled: true, exitCode: null }))),
            { once: true },
          );

          queueMicrotask(() => controller.abort());
        });
      },
    };

    const { code, stdout } = await cli(
      fx.stateDirectory,
      ['start', '-w', 'feature', '--json'],
      fx.project.root,
      { runner: attached, requests: upRequests },
      controller.signal,
    );

    assertEquals(upRequests.length, 1);
    assertEquals(upRequests[0].timeoutMs, null);
    assertEquals(JSON.parse(stdout).result.errors, ['operation_cancelled']);
    assertEquals(code, 130);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ── P7 Ergonomics Tests: Open (platform-aware opener) ──

Deno.test('p7 ergonomics: resolveOpener returns an absolute opener per OS', () => {
  const empty = () => undefined;

  // The platform and parent environment are injected so each branch holds on any host.
  assertEquals(resolveOpener('darwin', empty), { executable: '/usr/bin/open', env: {} });
  assertEquals(resolveOpener('linux', empty), { executable: '/usr/bin/xdg-open', env: {} });
  assertEquals(resolveOpener('windows', empty), null);
});

Deno.test('p7 ergonomics: the Linux opener forwards only present desktop-session variables', () => {
  const parent: Record<string, string> = {
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    XDG_RUNTIME_DIR: '/run/user/1000',
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    ACE_SECRET: 'never-forwarded',
  };

  assertEquals(
    resolveOpener('linux', (key) => parent[key]),
    {
      executable: '/usr/bin/xdg-open',
      env: {
        DISPLAY: ':0',
        WAYLAND_DISPLAY: 'wayland-0',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        XDG_RUNTIME_DIR: '/run/user/1000',
        PATH: '/usr/bin:/bin',
      },
    },
  );

  // Absent variables are left out, never synthesized.
  assertEquals(
    resolveOpener('linux', (key) => (key === 'DISPLAY' ? ':1' : undefined)),
    {
      executable: '/usr/bin/xdg-open',
      env: { DISPLAY: ':1' },
    },
  );

  // macOS `open` needs none of them.
  assertEquals(
    resolveOpener('darwin', (key) => parent[key]),
    {
      executable: '/usr/bin/open',
      env: {},
    },
  );
});

Deno.test('p7 ergonomics: open --print makes zero opener calls, returns URL envelope', async () => {
  const fx = await createFixture('open-print');

  try {
    const stateDir = join(fx.stateDirectory);

    // Open with --print.
    const { code, stdout, requests } = await cli(
      stateDir,
      ['open', 'web', '--print', '-w', 'feature', '--json'],
      fx.project.root,
    );

    assertEquals(code, 0);

    const envelope = JSON.parse(stdout);

    assertEquals(envelope.operation, 'Stacks.Open');
    assert(!requests.some(isOpener), '--print must not spawn a browser process');

    const data = (envelope.result as { success: boolean; data?: { endpoint: string; url: string } })
      .data!;

    assertEquals(data.endpoint, 'web');
    assert(data.url.startsWith('http://'), 'url must start with http://');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'p7 ergonomics: open without --print spawns platform opener via ProcessRunner',
  async () => {
    const fx = await createFixture('open-no-print');

    try {
      const stateDir = join(fx.stateDirectory);

      // Open without --print (human mode).
      const { requests } = await cli(stateDir, ['open', 'web', '-w', 'feature'], fx.project.root);

      // Find the opener call.
      const openerCalls = requests.filter(isOpener);

      assertEquals(openerCalls.length, 1);

      // The opener must receive exactly the URL as argv.
      assertEquals(openerCalls[0].argv.length, 1);
      assert(openerCalls[0].argv[0].startsWith('http://'), 'opener must receive a URL');

      // Verify stdin is closed (fire-and-forget).
      assertEquals(openerCalls[0].stdin, 'closed');

      // Verify output is capture (we don't need the output).
      assertEquals(openerCalls[0].output, 'capture');

      // The absolute opener and its minimal environment come from the resolver, never from PATH.
      const opener = resolveOpener();

      assert(opener, 'the test host must be macOS or Linux');
      assertEquals(openerCalls[0].executable, opener.executable);
      assertEquals(openerCalls[0].env, opener.env);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'p7 ergonomics: open reports a nonzero opener exit as a failure with details',
  async () => {
    const fx = await createFixture('open-opener-fails');

    try {
      const failingOpener = makeFakeRunner((request) =>
        isOpener(request)
          ? outcome({ exitCode: 1, stderr: 'no application can open the URL' })
          : null,
      );

      const { code, stdout, requests } = await cli(
        fx.stateDirectory,
        ['open', 'web', '-w', 'feature', '--json'],
        fx.project.root,
        failingOpener,
      );

      const envelope = JSON.parse(stdout);

      assertEquals(envelope.result.success, false);
      assertEquals(envelope.result.errors, ['opener_failed']);
      assertEquals(envelope.result.details, {
        stderr: 'no application can open the URL',
        exitCode: 1,
        truncated: false,
      });

      assert(code !== 0, 'a failed opener must not exit 0');
      assertEquals(requests.filter(isOpener).length, 1);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7 ergonomics: open propagates an opener that cannot be started', async () => {
  const fx = await createFixture('open-opener-missing');

  try {
    const requests: ProcessRequest[] = [];
    const fake = makeFakeRunner();

    const missingOpener: ProcessRunner = {
      run(request) {
        if (isOpener(request)) {
          requests.push(request);

          return Promise.resolve(fail('process_unavailable'));
        }

        return fake.runner.run(request);
      },
    };

    const { code, stdout } = await cli(
      fx.stateDirectory,
      ['open', 'web', '-w', 'feature', '--json'],
      fx.project.root,
      { runner: missingOpener, requests },
    );

    const envelope = JSON.parse(stdout);

    assertEquals(envelope.result.errors, ['process_unavailable']);
    assertEquals(code, 4);
    assertEquals(requests.length, 1);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7 ergonomics: open with unknown endpoint returns deterministic error', async () => {
  const fx = await createFixture('open-unknown');

  try {
    const stateDir = join(fx.stateDirectory);

    // Open with unknown endpoint.
    const { stdout } = await cli(
      stateDir,
      ['open', 'nonexistent', '--print', '-w', 'feature', '--json'],
      fx.project.root,
    );

    const envelope = JSON.parse(stdout);

    assertEquals(envelope.result.success, false);
    assert(
      envelope.result.errors?.includes('endpoint_unknown'),
      `expected endpoint_unknown, got: ${JSON.stringify(envelope.result.errors)}`,
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('p7 ergonomics: open with no context returns workspace_not_found', async () => {
  const fx = await createFixture('open-noctx');

  try {
    const stateDir = join(fx.stateDirectory);

    // Open without -w from outside the project.
    const { stdout } = await cli(stateDir, ['open', 'web', '--print', '--json'], testRoot);

    const envelope = JSON.parse(stdout);
    const { errors } = envelope.result as { success: boolean; errors?: string[] };

    assert(
      errors?.includes('project_required') || errors?.includes('workspace_not_found'),
      `expected project_required or workspace_not_found, got: ${JSON.stringify(errors)}`,
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ── P7 Ergonomics Tests: Current-context refusal and one JSON envelope ──

Deno.test(
  'p7 ergonomics: no context refusal returns project_required with zero calls',
  async () => {
    const fx = await createFixture('no-context-refusal');

    try {
      const stateDir = join(fx.stateDirectory);

      // From outside any project, restart/start/open should refuse.
      const { code, stdout, requests } = await cli(stateDir, ['restart', '--json'], testRoot);

      assertEquals(code, 2);
      const envelope = JSON.parse(stdout);

      assertEquals(envelope.result.success, false);
      assert(
        envelope.result.errors?.includes('project_required') ||
          envelope.result.errors?.includes('workspace_not_found'),
        `expected project_required or workspace_not_found, got: ${JSON.stringify(envelope.result.errors)}`,
      );

      assertEquals(requests.length, 0);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7 ergonomics: exactly one JSON envelope in output', async () => {
  const fx = await createFixture('one-envelope');

  try {
    const stateDir = join(fx.stateDirectory);

    // Restart with --json should produce exactly one JSON envelope.
    const { stdout } = await cli(stateDir, ['restart', '-w', 'feature', '--json'], fx.project.root);

    const lines = stdout.split('\n').filter(Boolean);

    assertEquals(lines.length, 1, 'exactly one JSON envelope');
    const envelope = JSON.parse(stdout);

    assertEquals(envelope.schemaVersion, 1);
    assert(typeof envelope.invocationId === 'string');
    assertEquals(envelope.operation, 'Stacks.Restart');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ── P7 Ergonomics Tests: Open stack-ergonomics regression (print vs browser) ──

Deno.test(
  'p7 ergonomics: open --print (non-JSON) emits exactly URL and zero opener calls',
  async () => {
    const fx = await createFixture('open-print-nonjson');

    try {
      const stateDir = join(fx.stateDirectory);

      // Open with --print in non-JSON (human) mode.
      const { code, stdout, requests } = await cli(
        stateDir,
        ['open', 'web', '--print', '-w', 'feature'],
        fx.project.root,
      );

      assertEquals(code, 0);

      // In non-JSON --print mode the stdout is exactly the URL line, not an envelope.
      const lines = stdout.split('\n').filter(Boolean);

      assertEquals(lines.length, 1, 'non-JSON --print must emit exactly one line');
      assert(lines[0].startsWith('http://'), 'output must be the URL');

      // Zero opener calls.
      assertEquals(requests.filter(isOpener).length, 0);

      // Zero compose lifecycle calls (print skips browser entirely).
      assertEquals(lifecycleCommands(requests).length, 0);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'p7 ergonomics: open without --print invokes opener and renders result data (no print shortcut)',
  async () => {
    const fx = await createFixture('open-no-print-nonjson');

    try {
      const stateDir = join(fx.stateDirectory);

      // Open without --print in non-JSON (human) mode.
      const { code, stdout, requests } = await cli(
        stateDir,
        ['open', 'web', '-w', 'feature'],
        fx.project.root,
      );

      assertEquals(code, 0);

      // Must NOT be the print-only URL shortcut: stdout must contain result data, not just a bare URL.
      const lines = stdout.split('\n').filter(Boolean);

      // In non-JSON mode without --print, renderEnvelope prints the result data (pretty-printed JSON).
      // Parse the entire stdout as one JSON value — it's { endpoint, url }, not a bare URL string.
      const data = JSON.parse(stdout);

      assert(data.endpoint === 'web', 'result data must contain endpoint');
      assert(
        typeof data.url === 'string' && data.url.startsWith('http://'),
        'result data must contain url',
      );

      // Must have invoked the browser opener.
      assertEquals(requests.filter(isOpener).length, 1);

      // Must NOT be a bare URL line (that's the --print shortcut).
      assert(
        !lines[0].startsWith('http://'),
        'open without --print must not emit the print-only URL shortcut',
      );

      // Must NOT be a single-line URL output (that's the --print shortcut).
      assert(
        lines.length > 1,
        'open without --print must emit multi-line result data, not the print shortcut',
      );
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('p7 ergonomics: open --print (JSON) remains one envelope', async () => {
  const fx = await createFixture('open-print-json');

  try {
    const stateDir = join(fx.stateDirectory);

    // Open with --print in JSON mode.
    const { stdout, requests } = await cli(
      stateDir,
      ['open', 'web', '--print', '-w', 'feature', '--json'],
      fx.project.root,
    );

    const lines = stdout.split('\n').filter(Boolean);

    assertEquals(lines.length, 1, 'JSON --print must emit exactly one envelope');
    const envelope = JSON.parse(stdout);

    assertEquals(envelope.operation, 'Stacks.Open');
    assert(envelope.result.success, `expected success: ${JSON.stringify(envelope.result)}`);

    // Zero opener calls.
    assertEquals(requests.filter(isOpener).length, 0);

    // The envelope must contain the URL in data.
    const data = (envelope.result as { success: boolean; data?: { endpoint: string; url: string } })
      .data!;

    assertEquals(data.endpoint, 'web');
    assert(data.url.startsWith('http://'), 'url must start with http://');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'p7 ergonomics: open without --print (JSON) remains one envelope with opener',
  async () => {
    const fx = await createFixture('open-no-print-json');

    try {
      const stateDir = join(fx.stateDirectory);

      // Open without --print in JSON mode.
      const { stdout, requests } = await cli(
        stateDir,
        ['open', 'web', '-w', 'feature', '--json'],
        fx.project.root,
      );

      const lines = stdout.split('\n').filter(Boolean);

      assertEquals(lines.length, 1, 'JSON open without --print must emit exactly one envelope');
      const envelope = JSON.parse(stdout);

      assertEquals(envelope.operation, 'Stacks.Open');
      assert(envelope.result.success, `expected success: ${JSON.stringify(envelope.result)}`);

      // Must have invoked the browser opener.
      assertEquals(requests.filter(isOpener).length, 1);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);
