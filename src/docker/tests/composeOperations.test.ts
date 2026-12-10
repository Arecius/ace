import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, silentTrace } from '@/core/trace.ts';
import { createCompose } from '@/docker/docker.ts';
import { ComposeAttach } from '@/docker/operations/composeAttach.ts';
import { ComposeBuild } from '@/docker/operations/composeBuild.ts';
import { ComposeDown } from '@/docker/operations/composeDown.ts';
import { ComposeExec } from '@/docker/operations/composeExec.ts';
import { ComposeLogs } from '@/docker/operations/composeLogs.ts';
import { ComposePassthrough } from '@/docker/operations/composePassthrough.ts';
import { ComposeRestart } from '@/docker/operations/composeRestart.ts';
import { ComposeRun } from '@/docker/operations/composeRun.ts';
import { ComposeStop } from '@/docker/operations/composeStop.ts';
import { ComposeUp } from '@/docker/operations/composeUp.ts';
import { FetchComposeDownCommand } from '@/docker/operations/fetchComposeDownCommand.ts';
import { FetchComposeModel } from '@/docker/operations/fetchComposeModel.ts';
import { FetchComposeServiceHashes } from '@/docker/operations/fetchComposeServiceHashes.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { recordingRunner } from './recordingRunner.ts';

const invocation = {
  directory: '/project',
  environment: { STACK_PORT: '38080' },
};

function composing(response = outcome({ stdout: 'done\n' })) {
  const controller = new AbortController();
  const { runner, requests } = recordingRunner(() => response);
  const compose = createCompose({ runner, signal: controller.signal });

  return { input: { compose, invocation }, requests, controller };
}

Deno.test(
  'Docker.FetchComposeModel orders global flags and returns the rendered model',
  async () => {
    const { input, requests, controller } = composing(
      outcome({ stdout: '{"services":{"web":{"image":"nginx:1.28"}}}' }),
    );

    assertEquals(
      await FetchComposeModel.execute({
        ...input,
        invocation: {
          ...invocation,
          files: ['/project/main.yml', '/project/mounts.yml'],
          environmentFiles: ['/project/default.env', '/project/local.env'],
          projectDirectory: '/project/checkout',
          projectName: 'ace-shop-feature',
          profiles: ['web', 'worker'],
          trailingFiles: ['/scratch/limits.yml'],
        },
      }),
      { services: { web: { image: 'nginx:1.28' } }, networks: {}, volumes: {} },
    );

    assertEquals(requests, [
      {
        executable: 'docker',
        parentBound: true,
        group: true,
        argv: [
          'compose',
          '-f',
          '/project/main.yml',
          '-f',
          '/project/mounts.yml',
          '--env-file',
          '/project/default.env',
          '--env-file',
          '/project/local.env',
          '--project-directory',
          '/project/checkout',
          '--project-name',
          'ace-shop-feature',
          '--profile',
          'web',
          '--profile',
          'worker',
          '-f',
          '/scratch/limits.yml',
          'config',
          '--format',
          'json',
        ],
        cwd: '/project',
        env: { STACK_PORT: '38080' },
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 120000,
        signal: controller.signal,
        captureBytes: 67108864,
      },
    ]);
  },
);

Deno.test('Docker.FetchComposeModel distinguishes refused and unreadable output', async () => {
  for (const [response, id] of [
    [outcome({ stdout: '{', truncated: true, exitCode: 1 }), 'compose_output_invalid'],
    [outcome({ stdout: '{' }), 'compose_output_invalid'],
    [outcome({ stdout: '{"services":[]}' }), 'compose_output_invalid'],
    [outcome({ stderr: 'invalid service', exitCode: 15 }), 'compose_failed'],
    [outcome({ stderr: 'permission denied', exitCode: 15 }), 'permission_denied'],
  ] as const) {
    const { input } = composing(response);
    const error = await assertRejects(() => FetchComposeModel.execute(input), Rejection);
    assertEquals(error.errors, [{ id }]);

    if (id !== 'compose_output_invalid') {
      assertEquals(error.fields, { childExitCode: 15 });
      assertEquals(error.details, {
        tool: 'docker compose',
        stderr: response.stderr,
        exitCode: 15,
        truncated: false,
      });
    }
  }
});

Deno.test('Docker.FetchComposeServiceHashes reads a service and hash per line', async () => {
  const { input, requests } = composing(outcome({ stdout: 'web aaa\ndb bbb\n' }));
  assertEquals(
    await FetchComposeServiceHashes.execute({
      ...input,
      services: ['web', 'db'],
      bestEffort: true,
    }),
    {
      hashes: new Map([
        ['web', 'aaa'],
        ['db', 'bbb'],
      ]),
    },
  );

  assertEquals(
    requests.map(({ argv, captureBytes }) => ({ argv, captureBytes })),
    [{ argv: ['compose', 'config', '--hash', 'web,db'], captureBytes: 67108864 }],
  );

  for (const stdout of ['{"services":{}}', 'web aaa\nweb bbb\n', '', 'web aaa bbb']) {
    const unreadable = composing(outcome({ stdout }));
    assertEquals(
      await FetchComposeServiceHashes.execute({ ...unreadable.input, services: ['web'] }),
      { hashes: null },
    );

    assertEquals(
      unreadable.requests.map(({ argv }) => argv),
      [['compose', 'config', '--hash', 'web']],
    );
  }

  for (const response of [
    outcome({ exitCode: 4, stdout: 'web aaa\n' }),
    outcome({ truncated: true, stdout: 'web aaa\n' }),
    outcome({ cancelled: true, exitCode: null }),
  ]) {
    const unusable = composing(response);
    assertEquals(
      await FetchComposeServiceHashes.execute({
        ...unusable.input,
        services: ['web'],
        bestEffort: true,
      }),
      null,
    );
  }
});

Deno.test('Docker.ComposeUp runs attached, detached, or detached with wait', async () => {
  const response = outcome({ exitCode: 2, stderr: 'a name conflict\n' });
  const { input, requests } = composing(response);
  const events: string[] = [];

  assertEquals(
    await runWithTrace(
      { ...silentTrace(), emit: (event) => events.push(String(event.event)) },
      () => {
        const started = ComposeUp.execute({
          ...input,
          services: ['web', 'db'],
          detached: true,
          steps: true,
        });

        requests[0].onOutput?.(new TextEncoder().encode('Container web Started\n'), 'stderr');

        return started;
      },
    ),
    response,
  );

  assertEquals(events, ['started', 'compose_step', 'completed']);
  assertEquals(await ComposeUp.execute({ ...input, services: [], detached: false }), response);
  assertEquals(
    await ComposeUp.execute({ ...input, services: ['db'], detached: true, wait: true }),
    response,
  );

  assertEquals(
    requests.map(({ argv, stdin, output, timeoutMs }) => ({ argv, stdin, output, timeoutMs })),
    [
      {
        argv: ['compose', 'up', '-d', 'web', 'db'],
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 120000,
      },
      { argv: ['compose', 'up'], stdin: 'inherit', output: 'stream', timeoutMs: null },
      {
        argv: ['compose', 'up', '-d', '--wait', 'db'],
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 120000,
      },
    ],
  );
});

Deno.test('Docker.ComposeUp only swallows an interruption with best effort', async () => {
  const { input, requests } = composing(
    outcome({ cancelled: true, timedOut: true, exitCode: null }),
  );

  const request = { ...input, services: ['web'], detached: true };

  const error = await assertRejects(() => ComposeUp.execute(request), Rejection);
  assertEquals(error.errors, [{ id: 'operation_cancelled' }]);
  assertEquals(await ComposeUp.execute({ ...request, bestEffort: true }), null);
  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['compose', 'up', '-d', 'web'],
      ['compose', 'up', '-d', 'web'],
    ],
  );
});

Deno.test('Docker.ComposeBuild builds the named services and reports a refusal', async () => {
  const { input, requests } = composing();
  assertEquals(await ComposeBuild.execute({ ...input, services: ['web', 'worker'] }), undefined);
  assertEquals(
    requests.map(({ argv, output }) => ({ argv, output })),
    [{ argv: ['compose', 'build', 'web', 'worker'], output: 'capture' }],
  );

  assertEquals(requests[0].onOutput, undefined);

  for (const [id, stderr] of [
    ['compose_failed', 'could not build web'],
    ['permission_denied', 'permission denied'],
  ]) {
    const refused = composing(outcome({ exitCode: 17, stderr }));

    const error = await assertRejects(
      () => ComposeBuild.execute({ ...refused.input, services: ['web'] }),
      Rejection,
    );

    assertEquals(error.errors, [{ id }]);
    assertEquals(error.fields, { childExitCode: 17 });
    assertEquals(error.details, { exitCode: 17, stderr, truncated: false, tool: 'docker compose' });
  }
});

Deno.test('Docker.ComposeRestart restarts the named services or all services', async () => {
  const response = outcome({ exitCode: 3, stderr: 'no container' });
  const { input, requests } = composing(response);
  assertEquals(await ComposeRestart.execute({ ...input, services: ['web', 'db'] }), response);
  assertEquals(await ComposeRestart.execute({ ...input, services: [] }), response);
  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['compose', 'restart', 'web', 'db'],
      ['compose', 'restart'],
    ],
  );
});

Deno.test('Docker.ComposeStop stops the named services or all services', async () => {
  const response = outcome({ exitCode: 3, stderr: 'no container' });
  const { input, requests } = composing(response);
  assertEquals(await ComposeStop.execute({ ...input, services: ['worker', 'web'] }), response);
  assertEquals(await ComposeStop.execute({ ...input, services: [] }), response);
  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['compose', 'stop', 'worker', 'web'],
      ['compose', 'stop'],
    ],
  );
});

Deno.test('Docker.ComposeDown removes orphans and removes volumes only when asked', async () => {
  const response = outcome({ exitCode: 3, stderr: 'network is in use' });
  const { input, requests } = composing(response);
  assertEquals(await ComposeDown.execute(input), response);
  assertEquals(await ComposeDown.execute({ ...input, volumes: true }), response);
  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['compose', 'down', '--remove-orphans'],
      ['compose', 'down', '--remove-orphans', '--volumes'],
    ],
  );

  assertEquals(
    await FetchComposeDownCommand.execute({ project: 'ace-shop-old' }),
    'docker compose --project-name ace-shop-old down --remove-orphans',
  );
});

Deno.test(
  'Docker.ComposeLogs streams with the requested tail, follow flag and deadline',
  async () => {
    const response = outcome({ stdout: 'web | ready\n', truncated: true });
    const { input, requests } = composing(response);
    assertEquals(
      await ComposeLogs.execute({ ...input, tail: 32, follow: false, timeoutMs: 900 }),
      response,
    );

    assertEquals(
      await ComposeLogs.execute({
        ...input,
        tail: 0,
        follow: true,
        service: 'web',
        timeoutMs: 1800,
      }),
      response,
    );

    assertEquals(
      requests.map(({ argv, output, timeoutMs }) => ({ argv, output, timeoutMs })),
      [
        { argv: ['compose', 'logs', '--tail', '32'], output: 'stream', timeoutMs: 900 },
        {
          argv: ['compose', 'logs', '--follow', '--tail', '0', 'web'],
          output: 'stream',
          timeoutMs: 1800,
        },
      ],
    );
  },
);

Deno.test('Docker.ComposeAttach takes the terminal with an optional index', async () => {
  const response = outcome({ exitCode: 1 });
  const { input, requests } = composing(response);
  assertEquals(await ComposeAttach.execute({ ...input, service: 'web', index: null }), response);
  assertEquals(await ComposeAttach.execute({ ...input, service: 'db', index: 3 }), response);
  assertEquals(
    requests.map(({ argv, output, stdin, timeoutMs }) => ({ argv, output, stdin, timeoutMs })),
    [
      { argv: ['compose', 'attach', 'web'], output: 'inherit', stdin: 'inherit', timeoutMs: null },
      {
        argv: ['compose', 'attach', '--index', '3', 'db'],
        output: 'inherit',
        stdin: 'inherit',
        timeoutMs: null,
      },
    ],
  );
});

Deno.test(
  'Docker.ComposeExec preserves command and environment arguments in both modes',
  async () => {
    const response = outcome({ exitCode: 7 });
    const { input, requests } = composing(response);
    const deadline = new AbortController();

    const step = {
      ...input,
      service: 'web',
      command: ['make', 'test=a b'],
      environment: { MODE: 'safe', EMPTY: '' },
      timeoutMs: 1800,
      linePrefix: '[2/4] ',
      until: deadline.signal,
    };

    assertEquals(await ComposeExec.execute(step), response);
    assertEquals(await ComposeExec.execute({ ...step, stdin: 'inherit' }), response);
    assertEquals(await ComposeExec.execute({ ...step, interactive: true }), response);
    assertEquals(
      requests.map(({ argv, output, stdin, timeoutMs, linePrefix }) => ({
        argv,
        output,
        stdin,
        timeoutMs,
        linePrefix,
      })),
      [
        {
          argv: [
            'compose',
            'exec',
            '-T',
            '-e',
            'MODE=safe',
            '-e',
            'EMPTY=',
            'web',
            'make',
            'test=a b',
          ],
          output: 'stream',
          stdin: 'closed',
          timeoutMs: 1800,
          linePrefix: '[2/4] ',
        },
        {
          argv: [
            'compose',
            'exec',
            '-T',
            '-e',
            'MODE=safe',
            '-e',
            'EMPTY=',
            'web',
            'make',
            'test=a b',
          ],
          output: 'stream',
          stdin: 'inherit',
          timeoutMs: 1800,
          linePrefix: '[2/4] ',
        },
        {
          argv: ['compose', 'exec', '-e', 'MODE=safe', '-e', 'EMPTY=', 'web', 'make', 'test=a b'],
          output: 'inherit',
          stdin: 'inherit',
          timeoutMs: null,
          linePrefix: undefined,
        },
      ],
    );

    deadline.abort();
    assertEquals(
      requests.map(({ signal }) => signal.aborted),
      [true, true, false],
    );
  },
);

Deno.test(
  'Docker.ComposeRun keeps the task labels, name and interrupt hooks in both modes',
  async () => {
    const response = outcome({ exitCode: 9 });
    const { input, requests } = composing(response);
    const deadline = new AbortController();
    const beforeInterrupt = () => Promise.resolve();
    const onInterrupt = () => {};

    const step = {
      ...input,
      service: 'worker',
      command: ['bin/check', '--quick'],
      environment: { MODE: 'fast pass' },
      labels: { 'dev.ace.operation': 'op1', 'dev.ace.owner': '/scratch/owner' },
      container: 'ace-shop-worker-op1-2',
      timeoutMs: 1700,
      linePrefix: '[1/2] ',
      until: deadline.signal,
      beforeInterrupt,
      onInterrupt,
    };

    assertEquals(await ComposeRun.execute(step), response);
    assertEquals(await ComposeRun.execute({ ...step, interactive: true }), response);
    assertEquals(
      requests.map(({ argv, output, stdin, timeoutMs, linePrefix }) => ({
        argv,
        output,
        stdin,
        timeoutMs,
        linePrefix,
      })),
      [
        {
          argv: [
            'compose',
            'run',
            '--rm',
            '--no-deps',
            '-T',
            '-e',
            'MODE=fast pass',
            '--label',
            'dev.ace.operation=op1',
            '--label',
            'dev.ace.owner=/scratch/owner',
            '--name',
            'ace-shop-worker-op1-2',
            'worker',
            'bin/check',
            '--quick',
          ],
          output: 'stream',
          stdin: 'closed',
          timeoutMs: 1700,
          linePrefix: '[1/2] ',
        },
        {
          argv: [
            'compose',
            'run',
            '--rm',
            '--no-deps',
            '-e',
            'MODE=fast pass',
            '--label',
            'dev.ace.operation=op1',
            '--label',
            'dev.ace.owner=/scratch/owner',
            '--name',
            'ace-shop-worker-op1-2',
            'worker',
            'bin/check',
            '--quick',
          ],
          output: 'inherit',
          stdin: 'inherit',
          timeoutMs: null,
          linePrefix: undefined,
        },
      ],
    );

    deadline.abort();
    assertEquals(
      requests.map(({ signal }) => signal.aborted),
      [true, false],
    );

    assertEquals(
      requests.map((request) => request.beforeInterrupt === beforeInterrupt),
      [true, true],
    );

    assertEquals(
      requests.map((request) => request.onInterrupt === onInterrupt),
      [true, true],
    );
  },
);

Deno.test(
  'Docker.ComposePassthrough preserves each user argument and has no deadline',
  async () => {
    const response = outcome({ exitCode: 10 });
    const { input, requests } = composing(response);
    assertEquals(
      await ComposePassthrough.execute({
        ...input,
        argv: ['exec', 'web', '--', 'echo', 'two words'],
      }),
      response,
    );

    assertEquals(
      requests.map(({ argv, output, stdin, timeoutMs }) => ({ argv, output, stdin, timeoutMs })),
      [
        {
          argv: ['compose', 'exec', 'web', '--', 'echo', 'two words'],
          output: 'inherit',
          stdin: 'inherit',
          timeoutMs: null,
        },
      ],
    );
  },
);
