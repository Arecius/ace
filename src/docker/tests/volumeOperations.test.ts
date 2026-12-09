import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { CreateOverlayVolume } from '@/docker/operations/createOverlayVolume.ts';
import { CreateVolume } from '@/docker/operations/createVolume.ts';
import { FetchVolumeRemovalCommand } from '@/docker/operations/fetchVolumeRemovalCommand.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import { ListVolumes } from '@/docker/operations/listVolumes.ts';
import { ListVolumesByLabel } from '@/docker/operations/listVolumesByLabel.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { dockerAnswering } from './dockerAnswering.ts';

const volumeFormat =
  '[{"Name":{{json .Name}},"Labels":{{json .Labels}},"CreatedAt":{{json .CreatedAt}}}]';

Deno.test(
  'Docker.InspectVolume reads the metadata of one volume or reports it missing',
  async () => {
    const { docker, requests } = dockerAnswering(({ argv }) =>
      argv.at(-1) === 'data'
        ? outcome({ stdout: '[{"Name":"data","Labels":{"role":"base"},"CreatedAt":"2026-01-01"}]' })
        : outcome({ exitCode: 1, stderr: 'Error: No such volume: missing' }),
    );

    assertEquals(await InspectVolume.execute({ docker, name: 'data' }), {
      Name: 'data',
      Labels: { role: 'base' },
      CreatedAt: '2026-01-01',
    });

    assertEquals(await InspectVolume.execute({ docker, name: 'missing' }), null);
    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['volume', 'inspect', '--format', volumeFormat, 'data'],
        ['volume', 'inspect', '--format', volumeFormat, 'missing'],
      ],
    );
  },
);

Deno.test(
  'Docker.ListVolumesByLabel lists by value, then inspects each distinct volume',
  async () => {
    const { inspection, requests } = dockerAnswering(({ argv }) => {
      if (argv[1] === 'ls') {
        return outcome({ stdout: 'data\nother\ndata\n' });
      }

      if (argv.at(-1) === 'data') {
        return outcome({ stdout: '[{"Name":"data","Labels":{"role":"base"}}]' });
      }

      return outcome({ exitCode: 1, stderr: 'No such volume' });
    });

    assertEquals(await ListVolumesByLabel.execute({ inspection, label: 'role', value: 'base' }), [
      { Name: 'data', Labels: { role: 'base' } },
    ]);

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['volume', 'ls', '--quiet', '--filter', 'label=role=base'],
        ['volume', 'inspect', '--format', volumeFormat, 'data'],
        ['volume', 'inspect', '--format', volumeFormat, 'other'],
      ],
    );
  },
);

Deno.test('Docker.ListVolumes reads only the requested labels from its listing', async () => {
  const { docker, requests } = dockerAnswering(() =>
    outcome({
      stdout: 'data\tbase\t\nscratch\tupper\tshop\n',
    }),
  );

  assertEquals(await ListVolumes.execute({ docker, label: 'role', labels: ['role', 'owner'] }), [
    { name: 'data', labels: { role: 'base', owner: '' } },
    { name: 'scratch', labels: { role: 'upper', owner: 'shop' } },
  ]);

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      [
        'volume',
        'ls',
        '--filter',
        'label=role',
        '--format',
        '{{.Name}}\t{{.Label "role"}}\t{{.Label "owner"}}',
      ],
    ],
  );
});

Deno.test('volume inspection and both listings retain Docker refusal identifiers', async () => {
  for (const [stderr, id] of [
    ['daemon refused the request', 'docker_inspect_failed'],
    ['permission denied', 'permission_denied'],
  ]) {
    const { docker, inspection } = dockerAnswering(() => outcome({ exitCode: 1, stderr }));

    for (const read of [
      () => InspectVolume.execute({ docker, name: 'data' }),
      () => ListVolumesByLabel.execute({ inspection, label: 'role', value: 'base' }),
      () => ListVolumes.execute({ docker, label: 'role', labels: ['role'] }),
    ]) {
      const error = await assertRejects(read, Rejection);

      assertEquals(error.errors, [{ id }]);
    }
  }

  const { docker, inspection } = dockerAnswering(({ argv }) =>
    outcome({ stdout: argv[1] === 'ls' ? 'data\n' : '{"Name":"data"}' }),
  );

  for (const read of [
    () => InspectVolume.execute({ docker, name: 'data' }),
    () => ListVolumesByLabel.execute({ inspection, label: 'role', value: 'base' }),
  ]) {
    const error = await assertRejects(read, Rejection);

    assertEquals(error.errors, [{ id: 'docker_output_invalid' }]);
  }
});

Deno.test('Docker.CreateVolume passes labels in order and returns Docker exit status', async () => {
  const { docker, requests } = dockerAnswering(({ argv }) =>
    argv.at(-1) === 'data'
      ? outcome({ stdout: 'data\n' })
      : outcome({ exitCode: 1, stderr: 'driver unavailable' }),
  );

  const labels = { role: 'scratch', owner: 'shop' };

  assertEquals(
    await CreateVolume.execute({ docker, name: 'data', labels }),
    outcome({ stdout: 'data\n' }),
  );

  assertEquals(
    await CreateVolume.execute({ docker, name: 'other', labels: {} }),
    outcome({ exitCode: 1, stderr: 'driver unavailable' }),
  );

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['volume', 'create', '--label', 'role=scratch', '--label', 'owner=shop', 'data'],
      ['volume', 'create', 'other'],
    ],
  );
});

Deno.test(
  'Docker.CreateOverlayVolume inspects lower and upper mountpoints before creating',
  async () => {
    const { docker, requests } = dockerAnswering(({ argv }) =>
      outcome({ stdout: argv[1] === 'inspect' ? ` /docker/${argv.at(-1)}\n` : 'data\n' }),
    );

    assertEquals(
      await CreateOverlayVolume.execute({
        docker,
        name: 'data',
        base: 'base',
        upper: 'upper',
        labels: { role: 'overlay' },
      }),
      outcome({ stdout: 'data\n' }),
    );

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['volume', 'inspect', '--format', '{{.Mountpoint}}', 'base'],
        ['volume', 'inspect', '--format', '{{.Mountpoint}}', 'upper'],
        [
          'volume',
          'create',
          '--driver',
          'local',
          '--opt',
          'type=overlay',
          '--opt',
          'device=overlay',
          '--opt',
          'o=lowerdir=/docker/base,upperdir=/docker/upper/upper,workdir=/docker/upper/work',
          '--label',
          'role=overlay',
          'data',
        ],
      ],
    );
  },
);

Deno.test('Docker.CreateOverlayVolume rejects an unusable mountpoint before creating', async () => {
  for (const [response, id] of [
    [outcome({ stdout: 'relative/path\n' }), 'docker_inspect_failed'],
    [outcome({ exitCode: 1, stderr: 'permission denied' }), 'permission_denied'],
  ] as const) {
    const { docker, requests } = dockerAnswering(() => response);

    const error = await assertRejects(
      () =>
        CreateOverlayVolume.execute({
          docker,
          name: 'data',
          base: 'base',
          upper: 'upper',
          labels: {},
        }),
      Rejection,
    );

    assertEquals(error.errors, [{ id }]);
    assertEquals(
      requests.map(({ argv }) => argv),
      [['volume', 'inspect', '--format', '{{.Mountpoint}}', 'base']],
    );
  }
});

Deno.test('Docker.RemoveVolumes records best-effort refusals and keeps removing', async () => {
  const { docker, requests } = dockerAnswering(({ argv }) => {
    if (argv[2] === 'busy') {
      return outcome({ exitCode: 1, stderr: 'volume is in use' });
    }

    if (argv[2] === 'timeout') {
      return outcome({ exitCode: null, timedOut: true });
    }

    return outcome();
  });

  assertEquals(
    await RemoveVolumes.execute({ docker, names: ['busy', 'timeout', 'data'], bestEffort: true }),
    [false, false, true],
  );

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['volume', 'rm', 'busy'],
      ['volume', 'rm', 'timeout'],
      ['volume', 'rm', 'data'],
    ],
  );

  requests.length = 0;

  const error = await assertRejects(
    () => RemoveVolumes.execute({ docker, names: ['timeout', 'data'] }),
    Rejection,
  );

  assertEquals(error.errors, [{ id: 'operation_timeout' }]);
  assertEquals(
    requests.map(({ argv }) => argv),
    [['volume', 'rm', 'timeout']],
  );
});

Deno.test('Docker.FetchVolumeRemovalCommand shows the same command used for removal', async () => {
  assertEquals(await FetchVolumeRemovalCommand.execute({ name: 'data' }), 'docker volume rm data');
});
