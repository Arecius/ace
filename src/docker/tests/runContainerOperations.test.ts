import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { CreateContainer } from '@/docker/operations/createContainer.ts';
import { FetchComposeVersion } from '@/docker/operations/fetchComposeVersion.ts';
import { FetchContainerStates } from '@/docker/operations/fetchContainerStates.ts';
import { FetchImageIds } from '@/docker/operations/fetchImageIds.ts';
import { FetchVersion } from '@/docker/operations/fetchVersion.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainerIdsByLabel } from '@/docker/operations/listContainerIdsByLabel.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { ListImagesByLabel } from '@/docker/operations/listImagesByLabel.ts';
import { ListNetworksByLabel } from '@/docker/operations/listNetworksByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { RemoveNetworks } from '@/docker/operations/removeNetworks.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { missingObject, outcome } from '../../../tests/helpers/fakeDocker.ts';
import { dockerAnswering } from './dockerAnswering.ts';

const containerFormat =
  '[{"Id":{{json .Id}},"Name":{{json .Name}},"Config":{"Labels":{{json .Config.Labels}}},' +
  '"HostConfig":{"PortBindings":{{json .HostConfig.PortBindings}}},' +
  '"NetworkSettings":{"Networks":{{json .NetworkSettings.Networks}}},' +
  '"Mounts":{{json .Mounts}},' +
  '"State":{"Status":{{json .State.Status}},"ExitCode":{{json .State.ExitCode}}' +
  '{{with index .State "Health"}},"Health":{"Status":{{json .Status}}}{{end}}}}]';

const stateFormat =
  '{"image":{{json .Image}},"labels":{{json .Config.Labels}},' +
  '"status":{{json .State.Status}},"healthcheck":{{json .Config.Healthcheck}},' +
  '"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}';

const refused = outcome({ exitCode: 1, stderr: 'daemon refused the request' });

// A deadline already passed: the client refuses to run Docker at all.
const passed = () => Date.now() - 1;

Deno.test('Docker.ListContainerIdsByLabel filters on every label, stopped ones too', async () => {
  const { docker, requests } = dockerAnswering(() => outcome({ stdout: 'run-1\n\n run-2 \n' }));

  assertEquals(
    await ListContainerIdsByLabel.execute({
      docker,
      labels: ['com.docker.compose.project=shop', 'dev.ace.operation'],
    }),
    ['run-1', 'run-2'],
  );

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        'label=com.docker.compose.project=shop',
        '--filter',
        'label=dev.ace.operation',
      ],
    ],
  );
});

Deno.test('Docker.ListContainerIdsByLabel rejects a refusal unless best effort', async () => {
  const { docker } = dockerAnswering(() => refused);
  const input = { docker, labels: ['dev.ace.operation=run'] };

  const error = await assertRejects(() => ListContainerIdsByLabel.execute(input), Rejection);

  assertEquals(error.errors, [{ id: 'docker_inspect_failed' }]);
  assertEquals(await ListContainerIdsByLabel.execute({ ...input, bestEffort: true }), null);
  assertEquals(
    await ListContainerIdsByLabel.execute({ ...input, deadline: passed(), bestEffort: true }),
    null,
  );
});

Deno.test(
  'Docker.InspectContainer tells a missing container from one Docker would not show',
  async () => {
    const { docker, requests } = dockerAnswering(({ argv }) => {
      if (argv.at(-1) === 'run-1') {
        return outcome({ stdout: '[{"Id":"c1","Name":"/run-1","Config":{"Labels":{"a":"b"}}}]' });
      }

      return argv.at(-1) === 'gone' ? missingObject('gone') : refused;
    });

    assertEquals(await InspectContainer.execute({ docker, id: 'run-1' }), {
      inspection: { Id: 'c1', Name: '/run-1', Config: { Labels: { a: 'b' } } },
    });

    assertEquals(await InspectContainer.execute({ docker, id: 'gone', bestEffort: true }), {
      inspection: null,
    });

    assertEquals(await InspectContainer.execute({ docker, id: 'other', bestEffort: true }), null);

    const error = await assertRejects(
      () => InspectContainer.execute({ docker, id: 'other' }),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'docker_inspect_failed' }]);
    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['container', 'inspect', '--format', containerFormat, 'run-1'],
        ['container', 'inspect', '--format', containerFormat, 'gone'],
        ['container', 'inspect', '--format', containerFormat, 'other'],
        ['container', 'inspect', '--format', containerFormat, 'other'],
      ],
    );
  },
);

Deno.test('Docker.RemoveContainers reports each container removed, going or refused', async () => {
  const { docker, requests } = dockerAnswering(({ argv }) => {
    if (argv.at(-1) === 'c1') {
      return outcome({ stdout: 'c1\n' });
    }

    return argv.at(-1) === 'c2'
      ? outcome({
          exitCode: 1,
          stderr: 'Error response from daemon: removal of container c2 is already in progress',
        })
      : refused;
  });

  assertEquals(
    await RemoveContainers.execute({ docker, ids: ['c1', 'c2', 'c3'], bestEffort: true }),
    ['removed', 'removing', 'refused'],
  );

  assertEquals(
    await RemoveContainers.execute({ docker, ids: ['c1'], deadline: passed(), bestEffort: true }),
    ['refused'],
  );

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['rm', '--force', 'c1'],
      ['rm', '--force', 'c2'],
      ['rm', '--force', 'c3'],
    ],
  );
});

Deno.test(
  'Docker.RemoveContainers, networks, images and volumes stop at a strict refusal',
  async () => {
    for (const [stderr, id] of [
      ['conflict: in use', 'docker_remove_failed'],
      ['permission denied', 'permission_denied'],
    ]) {
      const { docker, requests } = dockerAnswering(({ argv }) =>
        argv.at(-1) === 'first' ? outcome() : outcome({ exitCode: 1, stderr }),
      );

      const ids = ['first', 'second', 'third'];

      for (const remove of [
        () => RemoveContainers.execute({ docker, ids, strict: true }),
        () => RemoveNetworks.execute({ docker, ids, strict: true }),
        () => RemoveImages.execute({ docker, ids, strict: true }),
        () => RemoveVolumes.execute({ docker, names: ids, strict: true }),
      ]) {
        const error = await assertRejects(remove, Rejection);

        assertEquals(error.errors, [{ id }]);
        assertEquals(error.details?.stderr, stderr);
      }

      assertEquals(
        requests.map(({ argv }) => argv),
        [
          ['rm', '--force', 'first'],
          ['rm', '--force', 'second'],
          ['network', 'rm', 'first'],
          ['network', 'rm', 'second'],
          ['image', 'rm', 'first'],
          ['image', 'rm', 'second'],
          ['volume', 'rm', 'first'],
          ['volume', 'rm', 'second'],
        ],
      );
    }
  },
);

Deno.test(
  'Docker.RemoveNetworks and Docker.RemoveImages report each one without strict',
  async () => {
    const { docker } = dockerAnswering(({ argv }) => (argv.at(-1) === 'a' ? outcome() : refused));

    assertEquals(await RemoveNetworks.execute({ docker, ids: ['a', 'b'] }), [true, false]);
    assertEquals(await RemoveImages.execute({ docker, ids: ['b', 'a'] }), [false, true]);
  },
);

Deno.test(
  'Docker.CreateContainer creates from a local image and says why it could not',
  async () => {
    const answers: Record<string, ReturnType<typeof outcome>> = {
      held: outcome({ stdout: 'c9\n' }),
      quiet: outcome(),
      pulled: outcome({ exitCode: 125, stderr: 'Error: No such image: app:1' }),
      taken: outcome({
        exitCode: 125,
        stderr: 'Conflict. The container name "/taken" is already in use',
      }),
      other: refused,
    };

    const { docker, requests } = dockerAnswering(({ argv }) => answers[argv[2]]);

    const create = (name: string, deadline?: number) =>
      CreateContainer.execute({
        docker,
        name,
        labels: ['a=1', 'b=2'],
        network: 'none',
        image: 'app:1',
        command: ['true'],
        deadline,
        bestEffort: true,
      });

    assertEquals(await create('held'), { created: true, id: 'c9' });
    assertEquals(await create('quiet'), { created: true, id: null });
    assertEquals(await create('pulled'), { created: false, refusal: 'image_missing' });
    assertEquals(await create('taken'), { created: false, refusal: 'name_taken' });
    assertEquals(await create('other'), { created: false, refusal: 'refused' });
    assertEquals(await create('held', passed()), { created: false, refusal: 'refused' });
    assertEquals(requests.length, 5);
    assertEquals(requests[0].argv, [
      'create',
      '--name',
      'held',
      '--label',
      'a=1',
      '--label',
      'b=2',
      '--network',
      'none',
      '--pull',
      'never',
      'app:1',
      'true',
    ]);
  },
);

Deno.test('Docker.FetchImageIds reads one ID per image in one inspection', async () => {
  const { docker, requests } = dockerAnswering(({ argv }) =>
    argv.at(-1) === 'b:1'
      ? outcome({ stdout: '"sha256:a"\n"sha256:b"\n' })
      : outcome({ stdout: 'sha256:a\n' }),
  );

  assertEquals(await FetchImageIds.execute({ docker, images: ['a:1', 'b:1'] }), [
    'sha256:a',
    'sha256:b',
  ]);

  assertEquals(await FetchImageIds.execute({ docker, images: ['a:1'], bestEffort: true }), null);

  const error = await assertRejects(
    () => FetchImageIds.execute({ docker, images: ['a:1'] }),
    Rejection,
  );

  assertEquals(error.errors, [{ id: 'docker_output_invalid' }]);
  assertEquals(requests[0].argv, ['image', 'inspect', '--format', '{{json .Id}}', 'a:1', 'b:1']);

  const refusing = dockerAnswering(() => refused);

  assertEquals(
    await FetchImageIds.execute({ docker: refusing.docker, images: ['a:1'], bestEffort: true }),
    null,
  );
});

Deno.test(
  'Docker.FetchContainerStates reads whether each container has a healthcheck',
  async () => {
    const line = (healthcheck: string, health: string) =>
      `{"image":"sha256:a","labels":{"k":"v"},"status":"running","healthcheck":${healthcheck},"health":${health}}`;

    const { docker, requests } = dockerAnswering(() =>
      outcome({
        stdout: [
          line('null', 'null'),
          line('{"Test":["NONE"]}', 'null'),
          line('{"Test":["CMD","true"]}', '"healthy"'),
        ].join('\n'),
      }),
    );

    const state = { image: 'sha256:a', labels: { k: 'v' }, status: 'running' };

    assertEquals(await FetchContainerStates.execute({ docker, ids: ['c1', 'c2', 'c3'] }), [
      { ...state, healthcheck: false, health: null },
      { ...state, healthcheck: false, health: null },
      { ...state, healthcheck: true, health: 'healthy' },
    ]);

    assertEquals(requests[0].argv, [
      'container',
      'inspect',
      '--format',
      stateFormat,
      'c1',
      'c2',
      'c3',
    ]);

    const unreadable = dockerAnswering(() => outcome({ stdout: '{"labels":null}' }));
    const input = { docker: unreadable.docker, ids: ['c1'] };

    assertEquals(await FetchContainerStates.execute({ ...input, bestEffort: true }), null);

    const error = await assertRejects(() => FetchContainerStates.execute(input), Rejection);

    assertEquals(error.errors, [{ id: 'docker_output_invalid' }]);
  },
);

Deno.test('Docker.ListContainersByLabel, networks and images list by key or value', async () => {
  const { inspection, requests } = dockerAnswering(({ argv }) =>
    argv.includes('inspect') ? outcome({ stdout: '[{"Id":"x"}]' }) : outcome({ stdout: 'x\n' }),
  );

  const label = { inspection, label: 'com.docker.compose.project' };

  assertEquals(await ListContainersByLabel.execute({ ...label, value: 'shop' }), [{ Id: 'x' }]);
  assertEquals(await ListNetworksByLabel.execute(label), [{ Id: 'x' }]);
  assertEquals(await ListImagesByLabel.execute(label), [{ Id: 'x' }]);
  assertEquals(
    requests.filter(({ argv }) => !argv.includes('inspect')).map(({ argv }) => argv),
    [
      ['ps', '--all', '--quiet', '--filter', 'label=com.docker.compose.project=shop'],
      ['network', 'ls', '--quiet', '--filter', 'label=com.docker.compose.project'],
      ['image', 'ls', '--quiet', '--no-trunc', '--filter', 'label=com.docker.compose.project'],
    ],
  );
});

Deno.test(
  'Docker.FetchVersion and Docker.FetchComposeVersion return what Docker answered',
  async () => {
    const { docker, requests } = dockerAnswering(({ argv }) =>
      argv[0] === 'compose' ? outcome({ stdout: '2.30.0\n' }) : refused,
    );

    assertEquals(await FetchVersion.execute({ docker }), refused);
    assertEquals(await FetchComposeVersion.execute({ docker }), outcome({ stdout: '2.30.0\n' }));
    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['version', '--format', '{{.Server.Version}}'],
        ['compose', 'version', '--short'],
      ],
    );
  },
);
