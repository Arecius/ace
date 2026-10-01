import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';

import { succeed } from '@/core/operation.ts';
import { runCli } from '@/cli/run.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { loadProject } from '@/projects/load.ts';
import { resolveOpener } from '@/stacks/operations/open.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

// restart, start and open resolved from the current context: the CLI runs inside the
// registered workspace's checkout without -w. The -w paths live in p7_stack_ergonomics_test.

const testRoot = '/private/tmp/ace-tests';
const port = 20110;
const composeProject = 'ace-p8-fixture-current-abcd1234';

const nginx = 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';

const manifestYaml = `schemaVersion: 1
project:
  id: p8-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [web]
  endpoint: web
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
    image: ${nginx}
    ports:
      - "127.0.0.1:\${ACE_PORT_WEB}:80"
`;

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

// A persisted ready workspace, typed against the registry schema.
async function createFixture(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p8-${name}-` });
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspace');
  const stateDirectory = join(root, 'state');

  for (const directory of [projectRoot, workspaceRoot, stateDirectory]) {
    await Deno.mkdir(directory, { recursive: true });
  }

  for (const directory of [projectRoot, workspaceRoot]) {
    await Deno.writeTextFile(join(directory, 'ace.yaml'), manifestYaml);
    await Deno.writeTextFile(join(directory, 'compose.yaml'), composeYaml);
  }

  const loaded = await loadProject(join(projectRoot, 'ace.yaml'));

  assert(loaded.success, `fixture manifest must load: ${JSON.stringify(loaded)}`);
  const project = loaded.data;

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'p8-fixture',
    primaryManifest: project.manifestPath,
    primaryRoot: project.root,
    registeredAt: new Date().toISOString(),
  };

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: installation.id,
    name: 'current',
    root: workspaceRoot,
    composeProject,
    selectedServices: ['web'],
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
        daemonId: 'daemon-p8',
        host: '127.0.0.1',
        port,
        protocol: 'tcp',
        workspaceId: workspace.id,
        key: 'web',
      },
    ],
  };

  await Deno.writeTextFile(join(stateDirectory, 'registry.json'), JSON.stringify(registry));

  return { root, stateDirectory, workspace };
}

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

// Records every request; answers `compose config` with the rendered single-service model.
function makeRunner(onRequest: (request: ProcessRequest) => ProcessOutcome | null = () => null) {
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      const custom = onRequest(request);

      if (custom) {
        return Promise.resolve(succeed(custom));
      }

      if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'config') {
        const model = {
          services: {
            web: {
              image: nginx,
              ports: [
                { target: 80, published: String(port), host_ip: '127.0.0.1', protocol: 'tcp' },
              ],
            },
          },
          networks: { default: { name: `${composeProject}_default` } },
        };

        return Promise.resolve(succeed(outcome({ stdout: JSON.stringify(model) })));
      }

      return Promise.resolve(succeed(outcome()));
    },
  };

  return { runner, requests };
}

async function runCommand(
  args: string[],
  { cwd, stateDirectory }: { cwd: string; stateDirectory: string },
  { runner, requests } = makeRunner(),
) {
  let stdout = '';

  const code = await runCli({
    args: [...args, '--json'],
    cwd,
    environment: {},
    stateDirectory,
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    runner,
  });

  const lines = stdout.split('\n').filter(Boolean);

  assertEquals(lines.length, 1, 'exactly one JSON envelope');

  return { code, envelope: JSON.parse(lines[0]), requests };
}

// Compose commands other than the read-only `config` calls that prepare the invocation.
function lifecycle(requests: ProcessRequest[]): string[][] {
  return requests
    .filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config')
    .map((r) => composeTail(r.argv));
}

function openerRequests(requests: ProcessRequest[]): ProcessRequest[] {
  return requests.filter((r) => /(^|\/)(xdg-)?open$/.test(r.executable));
}

// --- Restart ---

Deno.test('restart from inside the workspace restarts it with one compose restart', async () => {
  const fx = await createFixture('restart');

  try {
    const { code, envelope, requests } = await runCommand(['restart'], {
      cwd: fx.workspace.root,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(code, 0);
    assertEquals(envelope.operation, 'Stacks.Restart');
    assertEquals(envelope.workspace, 'current');
    assertEquals(envelope.result.data, { services: ['web'] });
    assertEquals(lifecycle(requests), [['restart']]);

    const [restart] = requests.filter((r) => composeTail(r.argv)[0] === 'restart');

    assertEquals(restart.argv[restart.argv.indexOf('--project-name') + 1], composeProject);
    assertEquals(restart.cwd, fx.workspace.root);
    assertEquals(restart.env.ACE_PORT_WEB, String(port));
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('restart of an undeclared service is refused before any restart', async () => {
  const fx = await createFixture('restart-unknown');

  try {
    const { code, envelope, requests } = await runCommand(['restart', 'worker'], {
      cwd: fx.workspace.root,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(envelope.result.errors, ['service_unknown']);
    assertEquals(code, 2);
    assertEquals(lifecycle(requests), []);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('restart outside any project is refused with zero process calls', async () => {
  const fx = await createFixture('restart-noctx');

  try {
    const { code, envelope, requests } = await runCommand(['restart'], {
      cwd: testRoot,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(envelope.result.errors, ['project_required']);
    assertEquals(code, 2);
    assertEquals(requests.length, 0);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// --- Start (attached) ---

Deno.test(
  'start from inside the workspace runs attached compose up without a deadline',
  async () => {
    const fx = await createFixture('start');

    try {
      const { code, envelope, requests } = await runCommand(['start', 'web'], {
        cwd: fx.workspace.root,
        stateDirectory: fx.stateDirectory,
      });

      assertEquals(code, 0);
      assertEquals(envelope.operation, 'Stacks.Start');
      assertEquals(lifecycle(requests), [['up', 'web']]);

      const [up] = requests.filter((r) => composeTail(r.argv)[0] === 'up');

      assertEquals(up.stdin, 'inherit');
      assertEquals(up.output, 'stream');
      assertEquals(up.timeoutMs, null);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('start reports the exact nonzero child exit of compose up', async () => {
  const fx = await createFixture('start-fail');

  try {
    const failing = makeRunner((request) =>
      request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'up'
        ? outcome({ exitCode: 17, stderr: 'web exited with code 17' })
        : null,
    );

    const { code, envelope } = await runCommand(
      ['start'],
      { cwd: fx.workspace.root, stateDirectory: fx.stateDirectory },
      failing,
    );

    assertEquals(envelope.result.errors, ['compose_failed']);
    assertEquals(envelope.result.details, {
      stderr: 'web exited with code 17',
      exitCode: 17,
      truncated: false,
    });

    assertEquals(code, 4);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('start outside any project is refused with zero process calls', async () => {
  const fx = await createFixture('start-noctx');

  try {
    const { code, envelope, requests } = await runCommand(['start'], {
      cwd: testRoot,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(envelope.result.errors, ['project_required']);
    assertEquals(code, 2);
    assertEquals(requests.length, 0);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// --- Open ---

Deno.test('open --print from inside the workspace prints the default endpoint only', async () => {
  const fx = await createFixture('open-print');

  try {
    const { code, envelope, requests } = await runCommand(['open', '--print'], {
      cwd: fx.workspace.root,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(code, 0);
    assertEquals(envelope.operation, 'Stacks.Open');
    assertEquals(envelope.result.data, { endpoint: 'web', url: `http://127.0.0.1:${port}/` });
    assertEquals(openerRequests(requests), []);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('open from inside the workspace launches the absolute opener once', async () => {
  const fx = await createFixture('open');

  try {
    const { code, envelope, requests } = await runCommand(['open'], {
      cwd: fx.workspace.root,
      stateDirectory: fx.stateDirectory,
    });

    const opener = resolveOpener();

    assert(opener, 'the test host must be macOS or Linux');
    assert(
      ['/usr/bin/open', '/usr/bin/xdg-open'].includes(opener.executable),
      'the opener is launched by its absolute path, never a PATH lookup',
    );

    assertEquals(code, 0);
    assertEquals(envelope.result.data, { endpoint: 'web', url: `http://127.0.0.1:${port}/` });
    assertEquals(
      openerRequests(requests).map(({ executable, argv, env, stdin, output }) => ({
        executable,
        argv,
        env,
        stdin,
        output,
      })),
      [{ ...opener, argv: [`http://127.0.0.1:${port}/`], stdin: 'closed', output: 'capture' }],
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('open of an unknown endpoint fails without launching a browser', async () => {
  const fx = await createFixture('open-unknown');

  try {
    const { code, envelope, requests } = await runCommand(['open', 'admin'], {
      cwd: fx.workspace.root,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(envelope.result.errors, ['endpoint_unknown']);
    assertEquals(code, 2);
    assertEquals(openerRequests(requests), []);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('open outside any project is refused with zero process calls', async () => {
  const fx = await createFixture('open-noctx');

  try {
    const { code, envelope, requests } = await runCommand(['open'], {
      cwd: testRoot,
      stateDirectory: fx.stateDirectory,
    });

    assertEquals(envelope.result.errors, ['project_required']);
    assertEquals(code, 2);
    assertEquals(requests.length, 0);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});
