import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import type { Inspection } from '@/infrastructure/docker.ts';
import type { Project } from '@/projects/schemas.ts';
import type { Reservation, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';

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

function recordingRunner(respond: (request: ProcessRequest) => ProcessOutcome): {
  runner: ProcessRunner;
  requests: ProcessRequest[];
} {
  const requests: ProcessRequest[] = [];

  return {
    requests,
    runner: {
      run(request) {
        requests.push(request);

        return Promise.resolve(succeed(respond(request)));
      },
    },
  };
}

async function fixture(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `${name}-` });
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspace');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(workspaceRoot, { recursive: true });

  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'adapters-fixture' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } },
  });

  const project: Project = {
    manifest,
    manifestPath: join(projectRoot, 'ace.yaml'),
    root: projectRoot,
    hash: 'fixture-hash',
  };

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    name: 'adapters',
    root: workspaceRoot,
    composeProject: 'ace-adapters-fixture-adapters-abcd1234',
    selectedServices: ['web'],
    profiles: ['default'],
    repositories: {},
    definitionHash: 'fixture-hash',
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };

  const reservations: Reservation[] = [
    {
      daemonId: 'daemon-fixture',
      host: '127.0.0.1',
      port: 20000,
      protocol: 'tcp',
      workspaceId: workspace.id,
      key: 'web',
    },
  ];

  return { root, projectRoot, workspaceRoot, project, workspace, reservations };
}

function trace() {
  const report: Record<string, unknown> = {};

  return {
    report,
    trace: {
      invocationId: 'invocation-fixture',
      projectId: 'adapters-fixture',
      workspaceId: null,
      report,
      emit: () => {},
      output: () => {},
    },
  };
}

const composeConfig = (services: Record<string, unknown>) =>
  JSON.stringify({ services, volumes: {}, networks: {} });

// ── (a) One absolute Compose invocation ────────────────────────────

Deno.test(
  'compose invocation is absolute, cwd-independent, and strips ambient COMPOSE_* env',
  async () => {
    const previousFile = Deno.env.get('COMPOSE_FILE');
    const previousProject = Deno.env.get('COMPOSE_PROJECT_NAME');
    Deno.env.set('COMPOSE_FILE', '/bogus/compose.yaml');
    Deno.env.set('COMPOSE_PROJECT_NAME', 'bogus-project');

    try {
      const { root, project, workspace, reservations } = await fixture('compose-invocation');

      const { runner, requests } = recordingRunner(() =>
        outcome({ stdout: composeConfig({ web: { image: 'nginx' } }) }),
      );

      const { trace: t } = trace();

      const compose = createCompose({
        runner,
        signal: new AbortController().signal,
        stateDirectory: join(root, 'state'),
        trace: t,
      });

      const result = await compose.prepare({ project, workspace, reservations, overlay: false });

      assert(result.success);
      assertEquals(requests.length, 1);

      const request = requests[0];

      assertEquals(request.executable, 'docker');
      assertEquals(request.argv, [
        'compose',
        '-f',
        join(project.root, 'compose.yaml'),
        '--project-directory',
        project.root,
        '--project-name',
        workspace.composeProject,
        '--profile',
        'default',
        'config',
        '--format',
        'json',
      ]);

      assertEquals(request.cwd, project.root);
      assertEquals('COMPOSE_FILE' in request.env, false);
      assertEquals('COMPOSE_PROJECT_NAME' in request.env, false);
      assertEquals(request.env.ACE_PROJECT_ID, 'adapters-fixture');
      assertEquals(request.env.ACE_NAMESPACE, workspace.composeProject);
      assertEquals(request.env.ACE_PORT_WEB, '20000');
    } finally {
      if (previousFile === undefined) {
        Deno.env.delete('COMPOSE_FILE');
      } else {
        Deno.env.set('COMPOSE_FILE', previousFile);
      }

      if (previousProject === undefined) {
        Deno.env.delete('COMPOSE_PROJECT_NAME');
      } else {
        Deno.env.set('COMPOSE_PROJECT_NAME', previousProject);
      }
    }
  },
);

Deno.test('compose normalize failure reports compose_failed with the child exit code', async () => {
  const { root, project, workspace, reservations } = await fixture('compose-failed');
  const { runner } = recordingRunner(() => outcome({ exitCode: 3, stderr: 'boom' }));
  const { report, trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    stateDirectory: join(root, 'state'),
    trace: t,
  });

  const result = await compose.prepare({ project, workspace, reservations, overlay: false });

  assertEquals(result, fail('compose_failed'));
  assertEquals(report.childExitCode, 3);
});

Deno.test('compose normalize rejects unparseable output with compose_output_invalid', async () => {
  const { root, project, workspace, reservations } = await fixture('compose-invalid');
  const { runner } = recordingRunner(() => outcome({ stdout: 'not json' }));
  const { trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    stateDirectory: join(root, 'state'),
    trace: t,
  });

  const result = await compose.prepare({ project, workspace, reservations, overlay: false });

  assertEquals(result, fail('compose_output_invalid'));
});

Deno.test('compose command surfaces cancellation and timeout as specific identifiers', async () => {
  const { root, project } = await fixture('compose-interrupted');
  const { trace: t } = trace();

  for (const [identifier, flags] of Object.entries({
    operation_cancelled: { cancelled: true, exitCode: null },
    operation_timeout: { timedOut: true, exitCode: null },
  })) {
    const { runner } = recordingRunner(() => outcome(flags));

    const compose = createCompose({
      runner,
      signal: new AbortController().signal,
      stateDirectory: join(root, 'state'),
      trace: t,
    });

    const result = await compose.command({
      invocation: { prefix: ['compose'], environment: {}, directory: project.root },
      argv: ['config', '--format', 'json'],
    });

    assertEquals(result, fail(identifier));
  }
});

// ── (b) Normalize and validate the effective model ─────────────────

Deno.test('an unmanaged published port is rejected', async () => {
  const { root, project, workspace, reservations } = await fixture('compose-port');

  const { runner } = recordingRunner(() =>
    outcome({
      stdout: composeConfig({
        web: {
          image: 'nginx',
          ports: [{ target: 80, published: '9999', protocol: 'tcp', host_ip: '127.0.0.1' }],
        },
      }),
    }),
  );

  const { trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    stateDirectory: join(root, 'state'),
    trace: t,
  });

  const result = await compose.prepare({ project, workspace, reservations, overlay: true });

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors.includes('port_binding_invalid'), true);
  }
});

Deno.test('a bind-mount source outside the workspace root is rejected', async () => {
  const { root, project, workspace, reservations } = await fixture('compose-bind');
  const outside = join(root, 'outside');
  await Deno.mkdir(outside, { recursive: true });

  const { runner } = recordingRunner(() =>
    outcome({
      stdout: composeConfig({
        web: {
          image: 'nginx',
          volumes: [{ type: 'bind', source: outside, target: '/data' }],
        },
      }),
    }),
  );

  const { trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    stateDirectory: join(root, 'state'),
    trace: t,
  });

  const result = await compose.prepare({ project, workspace, reservations, overlay: true });

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors.includes('resource_ownership_unknown'), true);
  }
});

Deno.test('a build image tag outside the workspace namespace is rejected', async () => {
  const { root, project, workspace, reservations } = await fixture('compose-build-tag');

  const { runner } = recordingRunner(() =>
    outcome({
      stdout: composeConfig({
        web: { image: 'shared-server:local', build: { context: '.' } },
      }),
    }),
  );

  const { trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    stateDirectory: join(root, 'state'),
    trace: t,
  });

  const result = await compose.prepare({ project, workspace, reservations, overlay: true });

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors.includes('build_image_not_isolated'), true);
  }
});

// ── (c) Read-only label-based inspection ────────────────────────────

function containerOutcome(state: Record<string, unknown>): ProcessOutcome {
  return outcome({
    stdout: JSON.stringify([{ Id: 'container-fixture', Name: '/fixture', State: state }]),
  });
}

Deno.test('listByLabel inspects each identifier returned by the filtered listing', async () => {
  const requests: ProcessRequest[] = [];

  const responses: Record<string, ProcessOutcome> = {
    ps: outcome({ stdout: 'id-one\nid-two\n' }),
  };

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      if (request.argv[0] === 'ps') {
        return Promise.resolve(succeed(responses.ps));
      }

      const id = request.argv.at(-1)!;

      return Promise.resolve(
        succeed(
          outcome({
            stdout: JSON.stringify([
              { Id: id, Name: `/${id}`, State: { Status: 'running', ExitCode: 0 } },
            ]),
          }),
        ),
      );
    },
  };

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });
  const result = await inspection.listByLabel('container', 'dev.ace.managed=true');

  assert(result.success);
  assertEquals(
    requests.map((request) => request.argv),
    [
      ['ps', '--all', '--quiet', '--filter', 'label=dev.ace.managed=true'],
      ['container', 'inspect', 'id-one'],
      ['container', 'inspect', 'id-two'],
    ],
  );

  assertEquals(
    result.data.map((entry: Inspection) => entry.Id),
    ['id-one', 'id-two'],
  );
});

// ── (c) Bounded readiness waiting ───────────────────────────────────

Deno.test('a healthy container reports ready', async () => {
  const { runner } = recordingRunner(() =>
    containerOutcome({ Status: 'running', ExitCode: 0, Health: { Status: 'healthy' } }),
  );

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const result = await inspection.waitForReady({
    containerId: 'container-fixture',
    expectation: 'daemon',
    timeoutMs: 1000,
    pollIntervalMs: 10,
  });

  assertEquals(result, succeed({ state: 'ready' as const, exitCode: 0 }));
});

Deno.test(
  'a running daemon with no healthcheck reports readiness unverified, never ready',
  async () => {
    const { runner } = recordingRunner(() => containerOutcome({ Status: 'running', ExitCode: 0 }));

    const { signal } = new AbortController();
    const docker = createDocker({ runner, signal });
    const inspection = createDockerInspection({ docker, signal });

    const result = await inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'daemon',
      timeoutMs: 1000,
      pollIntervalMs: 10,
    });

    assertEquals(result, succeed({ state: 'unverified' as const, exitCode: 0 }));
  },
);

Deno.test('an unhealthy container fails with a specific identifier', async () => {
  const { runner } = recordingRunner(() =>
    containerOutcome({ Status: 'running', ExitCode: 0, Health: { Status: 'unhealthy' } }),
  );

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const result = await inspection.waitForReady({
    containerId: 'container-fixture',
    expectation: 'daemon',
    timeoutMs: 1000,
    pollIntervalMs: 10,
  });

  assertEquals(result, fail('readiness_unhealthy'));
});

Deno.test('a required one-shot exiting zero reports exited', async () => {
  const { runner } = recordingRunner(() => containerOutcome({ Status: 'exited', ExitCode: 0 }));

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const result = await inspection.waitForReady({
    containerId: 'container-fixture',
    expectation: 'oneshot',
    timeoutMs: 1000,
    pollIntervalMs: 10,
  });

  assertEquals(result, succeed({ state: 'exited' as const, exitCode: 0 }));
});

Deno.test('a required one-shot exiting nonzero reports task_failed', async () => {
  const { runner } = recordingRunner(() => containerOutcome({ Status: 'exited', ExitCode: 7 }));

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const result = await inspection.waitForReady({
    containerId: 'container-fixture',
    expectation: 'oneshot',
    timeoutMs: 1000,
    pollIntervalMs: 10,
  });

  assertEquals(result, fail('task_failed'));
});

Deno.test(
  'readiness waiting times out with readiness_timeout after polling repeatedly',
  async () => {
    let calls = 0;

    const { runner } = recordingRunner(() => {
      calls += 1;

      return containerOutcome({ Status: 'created', ExitCode: 0 });
    });

    const { signal } = new AbortController();
    const docker = createDocker({ runner, signal });
    const inspection = createDockerInspection({ docker, signal });

    const result = await inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'daemon',
      timeoutMs: 60,
      pollIntervalMs: 10,
    });

    assertEquals(result, fail('readiness_timeout'));
    assert(calls > 1, `expected multiple polls, got ${calls}`);
  },
);

Deno.test(
  'readiness waiting honours an already-aborted signal with operation_cancelled',
  async () => {
    const { runner, requests } = recordingRunner(() =>
      containerOutcome({ Status: 'created', ExitCode: 0 }),
    );

    const controller = new AbortController();
    controller.abort();

    const { signal } = controller;
    const docker = createDocker({ runner, signal });
    const inspection = createDockerInspection({ docker, signal });

    const result = await inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'daemon',
      timeoutMs: 1000,
      pollIntervalMs: 10,
    });

    assertEquals(result, fail('operation_cancelled'));
    assertEquals(requests.length, 0);
  },
);

// ── (d) Inspect missing-object detection for network/volume/container errors ──

Deno.test(
  'inspect treats a not-yet-created network as missing (network <name> not found)',
  async () => {
    const { runner } = recordingRunner(() =>
      outcome({
        exitCode: 1,
        stderr: 'Error response from daemon: network ace-nonexistent-xyz not found\n',
      }),
    );

    const { signal } = new AbortController();
    const docker = createDocker({ runner, signal });

    const result = await docker.inspect('network', 'ace-nonexistent-xyz');

    assert(result.success);
    assertEquals(result.data, null);
  },
);

Deno.test('inspect treats a missing volume as missing (no such volume)', async () => {
  const { runner } = recordingRunner(() =>
    outcome({
      exitCode: 1,
      stderr: 'Error response from daemon: get ace-nonexistent-xyz: no such volume\n',
    }),
  );

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });

  const result = await docker.inspect('volume', 'ace-nonexistent-xyz');

  assert(result.success);
  assertEquals(result.data, null);
});

Deno.test('inspect treats a missing container as missing (No such container)', async () => {
  const { runner } = recordingRunner(() =>
    outcome({
      exitCode: 1,
      stderr: 'Error response from daemon: No such container: ace-nonexistent-xyz\n',
    }),
  );

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });

  const result = await docker.inspect('container', 'ace-nonexistent-xyz');

  assert(result.success);
  assertEquals(result.data, null);
});

Deno.test('inspect rejects unrelated daemon errors with docker_inspect_failed', async () => {
  const { runner } = recordingRunner(() =>
    outcome({ exitCode: 1, stderr: 'Error response from daemon: permission denied\n' }),
  );

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });

  const result = await docker.inspect('network', 'ace-some-network');

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(result.errors[0], 'docker_inspect_failed');
  }
});
