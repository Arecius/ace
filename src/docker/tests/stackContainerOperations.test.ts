import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { ConnectNetwork } from '@/docker/operations/connectNetwork.ts';
import { CreateClient } from '@/docker/operations/createClient.ts';
import { DisconnectNetwork } from '@/docker/operations/disconnectNetwork.ts';
import { ExecContainer } from '@/docker/operations/execContainer.ts';
import { FetchContainerImages } from '@/docker/operations/fetchContainerImages.ts';
import { FetchContainerLogs } from '@/docker/operations/fetchContainerLogs.ts';
import { FetchContainerMounts } from '@/docker/operations/fetchContainerMounts.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { InspectNetwork } from '@/docker/operations/inspectNetwork.ts';
import { ListContainerIds } from '@/docker/operations/listContainerIds.ts';
import { ListContainerIdsByLabel } from '@/docker/operations/listContainerIdsByLabel.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { RunCleanupContainer } from '@/docker/operations/runCleanupContainer.ts';
import { RunContainer } from '@/docker/operations/runContainer.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { dockerAnswering } from './dockerAnswering.ts';
import { recordingRunner } from './recordingRunner.ts';

const containerFormat =
  '[{"Id":{{json .Id}},"Name":{{json .Name}},"Config":{"Labels":{{json .Config.Labels}}},' +
  '"HostConfig":{"PortBindings":{{json .HostConfig.PortBindings}}},' +
  '"NetworkSettings":{"Networks":{{json .NetworkSettings.Networks}}},' +
  '"Mounts":{{json .Mounts}},' +
  '"State":{"Status":{{json .State.Status}},"ExitCode":{{json .State.ExitCode}}' +
  '{{with index .State "Health"}},"Health":{"Status":{{json .Status}}}{{end}}}}]';

const networkFormat =
  '[{"Id":{{json .Id}},"Name":{{json .Name}},"Labels":{{json .Labels}},"Created":{{json .Created}}}]';

Deno.test(
  'Docker reads one container or network and lists distinct containers by label',
  async () => {
    const container = { Id: 'one', State: { Status: 'running', ExitCode: 0 } };
    const network = { Name: 'internal', Labels: { group: 'app' } };

    const { docker, inspection, requests } = dockerAnswering(({ argv }) => {
      if (argv[0] === 'ps') {
        return outcome({ stdout: ' one\n gone\none\n' });
      }

      if (argv.at(-1) === 'gone') {
        return outcome({ exitCode: 1, stderr: 'No such container: gone' });
      }

      return outcome({ stdout: JSON.stringify([argv[0] === 'network' ? network : container]) });
    });

    assertEquals(await InspectContainer.execute({ docker, id: 'one' }), { inspection: container });
    assertEquals(await InspectContainer.execute({ docker, id: 'gone' }), { inspection: null });
    assertEquals(await InspectNetwork.execute({ docker, name: 'internal' }), network);
    assertEquals(
      await ListContainersByLabel.execute({ inspection, label: 'group', value: 'app' }),
      [container],
    );

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['container', 'inspect', '--format', containerFormat, 'one'],
        ['container', 'inspect', '--format', containerFormat, 'gone'],
        ['network', 'inspect', '--format', networkFormat, 'internal'],
        ['ps', '--all', '--quiet', '--filter', 'label=group=app'],
        ['container', 'inspect', '--format', containerFormat, 'one'],
        ['container', 'inspect', '--format', containerFormat, 'gone'],
      ],
    );
  },
);

Deno.test('Docker inspection preserves refusal identifiers and supports best effort', async () => {
  for (const [response, id] of [
    [outcome({ exitCode: 1, stderr: 'daemon refused' }), 'docker_inspect_failed'],
    [outcome({ exitCode: 1, stderr: 'permission denied' }), 'permission_denied'],
    [outcome({ stdout: 'malformed' }), 'docker_output_invalid'],
  ] as const) {
    const { docker, inspection } = dockerAnswering(({ argv }) =>
      argv[0] === 'ps' ? outcome({ stdout: 'one\n' }) : response,
    );

    for (const action of [
      () => InspectContainer.execute({ docker, id: 'one' }),
      () => InspectNetwork.execute({ docker, name: 'internal' }),
      () => ListContainersByLabel.execute({ inspection, label: 'group' }),
    ]) {
      const refusal = await assertRejects(action, Rejection);

      assertEquals(refusal.errors, [{ id }]);
    }

    assertEquals(await InspectContainer.execute({ docker, id: 'one', bestEffort: true }), null);
  }
});

Deno.test(
  'Docker reads container IDs, image IDs and mounts with their existing projections',
  async () => {
    const running = outcome({ stdout: ' app-1\tapp-2\n' });
    const all = outcome({ stdout: 'full-1\nfull-2\n' });
    const filtered = outcome({ stdout: 'app-1\n' });
    const selected = outcome({ stdout: 'sha256:11\nsha256:22\n' });

    const mounts = outcome({
      stdout:
        '[{"Type":"bind","Source":"/work","RW":true},{"Type":"volume","Source":"/data","RW":false}]',
    });

    const { docker, requests } = dockerAnswering(({ argv }) => {
      if (argv[0] === 'ps') {
        if (argv.includes('--filter')) {
          return filtered;
        }

        return argv.includes('--all') ? all : running;
      }

      return argv[0] === 'inspect' ? mounts : selected;
    });

    assertEquals(await ListContainerIds.execute({ docker }), {
      outcome: running,
      ids: ['app-1', 'app-2'],
    });

    assertEquals(await ListContainerIds.execute({ docker, all: true, noTrunc: true }), {
      outcome: all,
      ids: ['full-1', 'full-2'],
    });

    assertEquals(
      await ListContainerIdsByLabel.execute({ docker, labels: ['group=app'], output: 'outcome' }),
      { outcome: filtered, ids: ['app-1'] },
    );

    assertEquals(await FetchContainerImages.execute({ docker, ids: ['full-1', 'full-2'] }), {
      outcome: selected,
      images: ['sha256:11', 'sha256:22'],
    });

    assertEquals(await FetchContainerMounts.execute({ docker, id: 'app-1' }), [
      { type: 'bind', source: '/work', writable: true },
      { type: 'volume', source: '/data', writable: false },
    ]);

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['ps', '--quiet'],
        ['ps', '--all', '--quiet', '--no-trunc'],
        ['ps', '--all', '--quiet', '--filter', 'label=group=app'],
        ['container', 'inspect', '--format', '{{.Image}}', 'full-1', 'full-2'],
        ['inspect', '--format', '{{json .Mounts}}', 'app-1'],
      ],
    );
  },
);

Deno.test('Docker preserves network, container command, log and removal outcomes', async () => {
  const already = outcome({ exitCode: 1, stderr: 'endpoint already exists' });
  const disconnected = outcome({ exitCode: 1, stderr: 'container is not connected' });
  const gone = outcome({ exitCode: 1, stderr: 'No such container: app' });
  const read = outcome({ stdout: 'data\n', stderr: 'notice\n' });

  const { docker, requests } = dockerAnswering(({ argv }) => {
    if (argv[0] === 'network') {
      return argv[1] === 'connect' ? already : disconnected;
    }

    return argv[0] === 'rm' ? gone : read;
  });

  assertEquals(await ConnectNetwork.execute({ docker, network: 'app-net', container: 'app' }), {
    outcome: already,
    settled: true,
  });

  assertEquals(await DisconnectNetwork.execute({ docker, network: 'app-net', container: 'app' }), {
    outcome: disconnected,
    settled: true,
  });

  assertEquals(
    await ExecContainer.execute({ docker, container: 'app', command: ['cat', '/data'] }),
    read,
  );

  assertEquals(await FetchContainerLogs.execute({ docker, container: 'app' }), read);
  assertEquals(await RemoveContainers.execute({ docker, ids: ['app'], output: 'outcome' }), {
    outcome: gone,
    missing: true,
  });

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['network', 'connect', 'app-net', 'app'],
      ['network', 'disconnect', 'app-net', 'app'],
      ['exec', 'app', 'cat', '/data'],
      ['logs', 'app'],
      ['rm', '--force', 'app'],
    ],
  );
});

Deno.test(
  'Docker.RunContainer keeps detached options and a one-shot command in order',
  async () => {
    const failure = outcome({ exitCode: 1, stderr: 'listen tcp: bind: address already in use' });

    const { docker, requests } = dockerAnswering(({ argv }) =>
      argv.includes('-d') ? failure : outcome(),
    );

    const detached = await RunContainer.execute({
      docker,
      detached: {
        name: 'app',
        network: 'app-net',
        restart: 'unless-stopped',
        labels: { group: 'app', scope: 'dev' },
        ports: [{ host: '127.0.0.1:443', container: 443 }],
      },
      mounts: [{ source: '/config', destination: '/etc/app', readOnly: true }],
      envFile: '/env',
      image: 'app:1',
      command: ['serve', '--tls'],
    });

    assertEquals(detached, { outcome: failure, portConflict: true });
    assertEquals(await RunContainer.execute({ docker, image: 'app:1', command: ['check'] }), {
      outcome: outcome(),
      portConflict: false,
    });

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        [
          'run',
          '-d',
          '--name',
          'app',
          '--network',
          'app-net',
          '--restart',
          'unless-stopped',
          '--label',
          'group=app',
          '--label',
          'scope=dev',
          '--env-file',
          '/env',
          '-p',
          '127.0.0.1:443:443',
          '-v',
          '/config:/etc/app:ro',
          'app:1',
          'serve',
          '--tls',
        ],
        ['run', '--rm', 'app:1', 'check'],
      ],
    );
  },
);

Deno.test(
  'Docker best-effort container operations return null when the runner times out',
  async () => {
    const { docker } = dockerAnswering(() => outcome({ timedOut: true, exitCode: null }));

    assertEquals(
      await RunContainer.execute({ docker, image: 'app:1', command: [], bestEffort: true }),
      null,
    );

    assertEquals(
      await RemoveContainers.execute({ docker, ids: ['app'], output: 'outcome', bestEffort: true }),
      null,
    );

    assertEquals(await ListContainerIds.execute({ docker, bestEffort: true }), null);
    assertEquals(await FetchContainerMounts.execute({ docker, id: 'app', bestEffort: true }), null);
  },
);

Deno.test('Docker runs a cleanup helper with its supervised, restricted invocation', async () => {
  const response = outcome({ stdout: 'done\n' });
  const { runner, requests } = recordingRunner(() => response);
  const { signal } = new AbortController();

  assertEquals(
    await RunCleanupContainer.execute({
      runner,
      signal,
      deadline: Date.now() - 1,
      name: 'cleanup-1',
      image: 'helper:1',
      folder: '/work',
      destination: '/cleanup',
      labels: { project: 'demo', purpose: 'cleanup' },
      script: 'find /cleanup -delete',
    }),
    response,
  );

  const [request] = requests;

  assertEquals(request.argv, [
    'run',
    '--rm',
    '--name',
    'cleanup-1',
    '--pull=missing',
    '--network',
    'none',
    '--user',
    '0:0',
    '--read-only',
    '--cap-drop=ALL',
    '--cap-add=DAC_OVERRIDE',
    '--cap-add=FOWNER',
    '--security-opt=no-new-privileges',
    '--pids-limit=32',
    '--memory=32m',
    '--cpus=0.5',
    '--label',
    'project=demo',
    '--label',
    'purpose=cleanup',
    '--mount',
    'type=bind,src=/work,dst=/cleanup,bind-recursive=disabled,bind-propagation=rprivate',
    '--entrypoint',
    '/bin/sh',
    'helper:1',
    '-c',
    'find /cleanup -delete',
  ]);

  assertEquals(
    [
      request.executable,
      request.cwd,
      request.stdin,
      request.output,
      request.timeoutMs,
      request.group,
      request.parentBound,
    ],
    ['docker', '/work', 'closed', 'capture', 1, true, true],
  );

  assertEquals(request.signal, signal);
});

Deno.test('Docker.CreateClient binds an injected runner and cancellation signal', async () => {
  const response = outcome({ stdout: 'logs\n' });
  const { runner, requests } = recordingRunner(() => response);
  const { signal } = new AbortController();
  const docker = await CreateClient.execute({ runner, signal });

  assertEquals(await FetchContainerLogs.execute({ docker, container: 'app' }), response);
  assertEquals(
    requests.map(({ argv, signal: used }) => ({ argv, signal: used })),
    [{ argv: ['logs', 'app'], signal }],
  );
});
