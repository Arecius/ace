import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { attempt, fail, succeed } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import {
  DockerReadCaptureBytes,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import type { Inspection } from '@/infrastructure/docker.ts';
import type { Project } from '@/projects/schemas.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { testRoot } from './helpers/test-root.ts';
import { resultOf } from './helpers/result.ts';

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
    compose: { files: ['compose.yaml'], profiles: ['default'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } },
  });

  const project: Project = {
    manifest,
    manifestPath: join(projectRoot, 'ace.yaml'),
    directory: projectRoot,
    root: projectRoot,
    hash: 'fixture-hash',
  };

  const composeProject = 'ace-adapters-fixture-adapters-abcd1234';

  const context: DerivedContext = {
    project,
    manifest,
    projectRoot,
    workspaceName: 'adapters',
    workspaceRoot,
    composeProject,
    ports: [{ key: 'web', port: 20000 }],
    variant: { name: null, set: {} },
    runningVariant: null,
    environment: {
      ACE_PROJECT_ID: 'adapters-fixture',
      ACE_WORKSPACE: 'adapters',
      ACE_NAMESPACE: composeProject,
      ACE_WORKSPACE_ROOT: workspaceRoot,
      ACE_PORT_WEB: '20000',
    },
  };

  return { root, projectRoot, workspaceRoot, project, context };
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
      const { project, context } = await fixture('compose-invocation');

      const { runner, requests } = recordingRunner(() =>
        outcome({
          stdout: composeConfig({
            web: {
              image: 'nginx',
              ports: [{ target: 80, published: '20000', protocol: 'tcp', host_ip: '127.0.0.1' }],
            },
          }),
        }),
      );

      const { trace: t } = trace();

      const compose = createCompose({
        runner,
        signal: new AbortController().signal,
        trace: t,
      });

      const result = await resultOf(() => compose.prepare({ context }));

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
        context.composeProject,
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
      assertEquals(request.env.ACE_NAMESPACE, context.composeProject);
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
  const { context } = await fixture('compose-failed');
  const { runner } = recordingRunner(() => outcome({ exitCode: 3, stderr: 'boom' }));
  const { report, trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    trace: t,
  });

  // The exit code is a field of the refusal, which the bridge puts in the report.
  const result = await attempt(t, () => compose.prepare({ context }));

  assertEquals(result, {
    success: false,
    errors: [{ id: 'compose_failed' }],
    details: { stderr: 'boom', exitCode: 3, truncated: false, tool: 'docker compose' },
  });

  assertEquals(report, { childExitCode: 3 });
});

Deno.test('compose normalize rejects unparseable output with compose_output_invalid', async () => {
  const { context } = await fixture('compose-invalid');
  const { runner } = recordingRunner(() => outcome({ stdout: 'not json' }));
  const { trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    trace: t,
  });

  const result = await resultOf(() => compose.prepare({ context }));

  assertEquals(result, fail('compose_output_invalid'));
});

Deno.test('compose normalize reads the model whole and rejects a cut one', async () => {
  const { context } = await fixture('compose-large');

  const { runner, requests } = recordingRunner(() =>
    outcome({ stdout: '"tail of a model"', truncated: true }),
  );

  const { trace: t } = trace();

  const compose = createCompose({
    runner,
    signal: new AbortController().signal,
    trace: t,
  });

  const result = await resultOf(() => compose.prepare({ context }));

  assertEquals(result, fail('compose_output_invalid'));
  assertEquals(requests.length, 1);
  assertEquals(requests[0].argv.slice(-3), ['config', '--format', 'json']);
  assertEquals(requests[0].captureBytes, DockerReadCaptureBytes);
});

Deno.test('compose command surfaces cancellation and timeout as specific identifiers', async () => {
  const { project } = await fixture('compose-interrupted');
  const { trace: t } = trace();

  for (const [identifier, flags] of Object.entries({
    operation_cancelled: { cancelled: true, exitCode: null },
    operation_timeout: { timedOut: true, exitCode: null },
  })) {
    const { runner } = recordingRunner(() => outcome(flags));

    const compose = createCompose({
      runner,
      signal: new AbortController().signal,
      trace: t,
    });

    const result = await resultOf(() =>
      compose.command({
        invocation: { prefix: ['compose'], environment: {}, directory: project.root },
        argv: ['config', '--format', 'json'],
      }),
    );

    assertEquals(result, fail(identifier));
  }
});

// ── (b) Normalize and validate the effective model ─────────────────

Deno.test('an unmanaged published port is rejected', async () => {
  const { context } = await fixture('compose-port');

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
    trace: t,
  });

  const result = await resultOf(() => compose.prepare({ context }));

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(
      result.errors.some(({ id }: { id: string }) => id === 'port_binding_invalid'),
      true,
    );
  }
});

Deno.test('a bind-mount source outside the workspace root is rejected', async () => {
  const { root, context } = await fixture('compose-bind');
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
    trace: t,
  });

  const result = await resultOf(() => compose.prepare({ context }));

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(
      result.errors.some(({ id }: { id: string }) => id === 'resource_ownership_unknown'),
      true,
    );
  }
});

Deno.test('a build image tag outside the workspace namespace is rejected', async () => {
  const { context } = await fixture('compose-build-tag');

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
    trace: t,
  });

  const result = await resultOf(() => compose.prepare({ context }));

  assertEquals(result.success, false);

  if (!result.success) {
    assertEquals(
      result.errors.some(({ id }: { id: string }) => id === 'build_image_not_isolated'),
      true,
    );
  }
});

Deno.test('inspecting an image without labels reads them as null', async () => {
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      // What Docker prints for an image like alpine:3, whose config has no `Labels` key.
      return Promise.resolve(
        succeed(
          outcome({
            stdout: '[{"Id":"sha256:abc","RepoTags":["alpine:3"],"Config":{"Labels":null}}]',
          }),
        ),
      );
    },
  };

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const result = await resultOf(() => docker.inspect('image', 'alpine:3'));

  assert(result.success);
  assertEquals(result.data, { Id: 'sha256:abc', RepoTags: ['alpine:3'], Config: { Labels: null } });

  // `.Config.Labels` fails the whole template on such an image ("map has no entry for key
  // "Labels""); `index` reads the missing key as null.
  assertEquals(requests[0].argv.slice(0, 3), ['image', 'inspect', '--format']);
  assertEquals(
    requests[0].argv[3],
    '[{"Id":{{json .Id}},"RepoTags":{{json .RepoTags}},' +
      '"Config":{"Labels":{{json (index .Config "Labels")}}}}]',
  );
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
  const result = await resultOf(() => inspection.listByLabel('container', 'dev.ace.managed=true'));

  assert(result.success);
  assertEquals(
    requests.map((request) => request.argv.filter((word) => !word.startsWith('[{'))),
    [
      ['ps', '--all', '--quiet', '--filter', 'label=dev.ace.managed=true'],
      ['container', 'inspect', '--format', 'id-one'],
      ['container', 'inspect', '--format', 'id-two'],
    ],
  );

  // Only the fields Ace reads are requested; the template is one argument.
  assertEquals(requests[1].argv.length, 5);
  assertEquals(requests[1].argv[3].startsWith('[{"Id":{{json .Id}}'), true);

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

  const result = await resultOf(() =>
    inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'daemon',
      timeoutMs: 1000,
      pollIntervalMs: 10,
    }),
  );

  assertEquals(result, succeed({ state: 'ready' as const, exitCode: 0 }));
});

Deno.test(
  'a running daemon with no healthcheck reports readiness unverified, never ready',
  async () => {
    const { runner } = recordingRunner(() => containerOutcome({ Status: 'running', ExitCode: 0 }));

    const { signal } = new AbortController();
    const docker = createDocker({ runner, signal });
    const inspection = createDockerInspection({ docker, signal });

    const result = await resultOf(() =>
      inspection.waitForReady({
        containerId: 'container-fixture',
        expectation: 'daemon',
        timeoutMs: 1000,
        pollIntervalMs: 10,
      }),
    );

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

  const result = await resultOf(() =>
    inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'daemon',
      timeoutMs: 1000,
      pollIntervalMs: 10,
    }),
  );

  assertEquals(result, fail('readiness_unhealthy'));
});

Deno.test('a required one-shot exiting zero reports exited', async () => {
  const { runner } = recordingRunner(() => containerOutcome({ Status: 'exited', ExitCode: 0 }));

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const result = await resultOf(() =>
    inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'oneshot',
      timeoutMs: 1000,
      pollIntervalMs: 10,
    }),
  );

  assertEquals(result, succeed({ state: 'exited' as const, exitCode: 0 }));
});

Deno.test('a required one-shot exiting nonzero reports task_failed', async () => {
  const { runner } = recordingRunner(() => containerOutcome({ Status: 'exited', ExitCode: 7 }));

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const result = await resultOf(() =>
    inspection.waitForReady({
      containerId: 'container-fixture',
      expectation: 'oneshot',
      timeoutMs: 1000,
      pollIntervalMs: 10,
    }),
  );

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

    const result = await resultOf(() =>
      inspection.waitForReady({
        containerId: 'container-fixture',
        expectation: 'daemon',
        timeoutMs: 60,
        pollIntervalMs: 10,
      }),
    );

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

    const result = await resultOf(() =>
      inspection.waitForReady({
        containerId: 'container-fixture',
        expectation: 'daemon',
        timeoutMs: 1000,
        pollIntervalMs: 10,
      }),
    );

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

    const result = await resultOf(() => docker.inspect('network', 'ace-nonexistent-xyz'));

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

  const result = await resultOf(() => docker.inspect('volume', 'ace-nonexistent-xyz'));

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

  const result = await resultOf(() => docker.inspect('container', 'ace-nonexistent-xyz'));

  assert(result.success);
  assertEquals(result.data, null);
});

Deno.test('inspect rejects unrelated daemon errors with docker_inspect_failed', async () => {
  const { runner } = recordingRunner(() =>
    outcome({ exitCode: 1, stderr: 'Cannot connect to the Docker daemon. Is it running?\n' }),
  );

  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });

  const result = await resultOf(() => docker.inspect('network', 'ace-some-network'));

  assertEquals(result, {
    success: false,
    errors: [{ id: 'docker_inspect_failed' }],
    details: {
      stderr: 'Cannot connect to the Docker daemon. Is it running?\n',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    },
  });
});

function captured(stdout: string, truncated = false): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr: '',
    truncated,
  };
}

Deno.test('docker inspection rejects parseable truncated JSON', async () => {
  const runner: ProcessRunner = {
    run: () => Promise.resolve(succeed(captured('[{"Id":"abcdef123456"}]', true))),
  };

  const docker = createDocker({ runner, signal: new AbortController().signal });

  assertEquals(await resultOf(() => docker.inspect('container', 'abcdef123456')), {
    success: false,
    errors: [{ id: 'docker_output_invalid' }],
    details: { stderr: '', exitCode: 0, truncated: false, tool: 'docker' },
  });
});
