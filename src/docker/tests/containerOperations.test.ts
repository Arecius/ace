import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { FetchImagePresence } from '@/docker/operations/fetchImagePresence.ts';
import { ListVolumeContainerIds } from '@/docker/operations/listVolumeContainerIds.ts';
import { ListVolumeContainers } from '@/docker/operations/listVolumeContainers.ts';
import { RunHelperContainer } from '@/docker/operations/runHelperContainer.ts';
import { StartContainers } from '@/docker/operations/startContainers.ts';
import { StopContainers } from '@/docker/operations/stopContainers.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { dockerAnswering } from './dockerAnswering.ts';

Deno.test(
  'Docker.RunHelperContainer runs a networkless one-shot with its volume mounts',
  async () => {
    const { docker, requests } = dockerAnswering(({ argv }) =>
      argv.at(-1) === 'ls'
        ? outcome({ stdout: 'file\n' })
        : outcome({ exitCode: 127, stderr: 'missing tool' }),
    );

    const input = {
      docker,
      image: 'app:1',
      mounts: [
        { volume: 'source', destination: '/from', readOnly: true },
        { volume: 'target', destination: '/to' },
      ],
    };

    assertEquals(
      await RunHelperContainer.execute({ ...input, script: 'ls' }),
      outcome({ stdout: 'file\n' }),
    );

    assertEquals(
      await RunHelperContainer.execute({ ...input, script: 'copy' }),
      outcome({ exitCode: 127, stderr: 'missing tool' }),
    );

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        [
          'run',
          '--rm',
          '--network',
          'none',
          '--user',
          '0',
          '--entrypoint',
          'sh',
          '-v',
          'source:/from:ro',
          '-v',
          'target:/to',
          'app:1',
          '-c',
          'ls',
        ],
        [
          'run',
          '--rm',
          '--network',
          'none',
          '--user',
          '0',
          '--entrypoint',
          'sh',
          '-v',
          'source:/from:ro',
          '-v',
          'target:/to',
          'app:1',
          '-c',
          'copy',
        ],
      ],
    );
  },
);

Deno.test(
  'Docker.ListVolumeContainerIds reads IDs for running and stopped containers',
  async () => {
    const { docker, requests } = dockerAnswering(() => outcome({ stdout: 'db-1\n\nmigrate-1\n' }));

    assertEquals(await ListVolumeContainerIds.execute({ docker, volume: 'data' }), [
      'db-1',
      'migrate-1',
    ]);

    assertEquals(
      requests.map(({ argv }) => argv),
      [['ps', '--all', '--quiet', '--filter', 'volume=data']],
    );
  },
);

Deno.test('Docker.ListVolumeContainers reads state and Compose labels from Docker', async () => {
  const { docker, requests } = dockerAnswering(() =>
    outcome({ stdout: 'db-1\trunning\tFalse\tdb\nmigrate-1\texited\tTrue\t\n' }),
  );

  assertEquals(await ListVolumeContainers.execute({ docker, volume: 'data' }), [
    { id: 'db-1', running: true, oneoff: false, service: 'db' },
    { id: 'migrate-1', running: false, oneoff: true, service: '' },
  ]);

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      [
        'ps',
        '--all',
        '--filter',
        'volume=data',
        '--format',
        '{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.oneoff"}}\t{{.Label "com.docker.compose.service"}}',
      ],
    ],
  );
});

Deno.test('both container listings retain Docker refusal identifiers', async () => {
  for (const [stderr, id] of [
    ['daemon refused the request', 'docker_inspect_failed'],
    ['permission denied', 'permission_denied'],
  ]) {
    const { docker } = dockerAnswering(() => outcome({ exitCode: 1, stderr }));

    for (const list of [ListVolumeContainerIds, ListVolumeContainers]) {
      const error = await assertRejects(() => list.execute({ docker, volume: 'data' }), Rejection);

      assertEquals(error.errors, [{ id }]);
    }
  }
});

Deno.test(
  'Docker.FetchImagePresence inspects only the ID and reports success or failure',
  async () => {
    const { docker, requests } = dockerAnswering(({ argv }) =>
      argv.at(-1) === 'app:1' ? outcome({ stdout: 'sha256:1\n' }) : outcome({ exitCode: 1 }),
    );

    assertEquals(await FetchImagePresence.execute({ docker, image: 'app:1' }), true);
    assertEquals(await FetchImagePresence.execute({ docker, image: 'missing:1' }), false);
    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['image', 'inspect', '--format', '{{.Id}}', 'app:1'],
        ['image', 'inspect', '--format', '{{.Id}}', 'missing:1'],
      ],
    );
  },
);

Deno.test('Docker.StopContainers and Docker.StartContainers act on each ID in order', async () => {
  const { docker, requests } = dockerAnswering(({ argv }) =>
    argv[0] === 'stop' ? outcome({ stdout: 'db-1\ncache-1\n' }) : outcome(),
  );

  const input = { docker, ids: ['db-1', 'cache-1'] };

  assertEquals(await StopContainers.execute(input), outcome({ stdout: 'db-1\ncache-1\n' }));
  assertEquals(await StartContainers.execute(input), true);
  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['stop', 'db-1', 'cache-1'],
      ['start', 'db-1', 'cache-1'],
    ],
  );
});

Deno.test(
  'Docker.StopContainers exposes the exit status while a failed start returns false',
  async () => {
    const response = outcome({ exitCode: 1, stderr: 'container does not exist' });
    const { docker } = dockerAnswering(() => response);

    assertEquals(await StopContainers.execute({ docker, ids: ['db-1'] }), response);
    assertEquals(await StartContainers.execute({ docker, ids: ['db-1'] }), false);

    const timeout = dockerAnswering(() => outcome({ exitCode: null, timedOut: true }));

    assertEquals(await StartContainers.execute({ docker: timeout.docker, ids: ['db-1'] }), false);
  },
);
