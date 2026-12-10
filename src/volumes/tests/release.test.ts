import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { ListUnusedSnapshots } from '@/volumes/operations/listUnusedSnapshots.ts';
import { Release } from '@/volumes/operations/release.ts';

const project = 'ace-cru-feature-2222bbbb';

const all = (snapshots: { name: string }[]) =>
  Promise.resolve({ own: new Set(snapshots.map(({ name }) => name)), gone: new Set<string>() });

function releasing({ listFails = false, undeletable = [] as string[] } = {}) {
  const calls: string[][] = [];
  const events: string[] = [];

  const rows = [
    `${project}_pgdata_seedupper\tupper\tace-cru-default-1111aaaa_pgdata_seedbase\t${project}\t`,
    'ace-cru-other-3333cccc_pgdata_seedupper\tupper\tace-cru-default-1111aaaa_pgdata_seedbase\tace-cru-other-3333cccc\t',
    'ace-cru-default-1111aaaa_pgdata_seedbase\tbase\t\tace-cru-default-1111aaaa\t',
    'ace-cru-default-1111aaaa_redis_seedbase\tbase\t\tace-cru-default-1111aaaa\t',
  ];

  const docker = {
    command: (argv: string[]) => {
      calls.push(argv);

      if (argv[1] === 'ls') {
        return Promise.resolve(
          listFails
            ? { exitCode: 1, stdout: '', stderr: 'daemon down' }
            : { exitCode: 0, stdout: rows.join('\n'), stderr: '' },
        );
      }

      if (undeletable.includes(argv[2])) {
        return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'volume is in use' });
      }

      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    },
  } as unknown as Docker;

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'cru',
    workspaceId: 'feature',
    report: {},
    emit: ({ event, operation }) => {
      events.push(event === 'notice' || event === 'change' ? event : `${operation} ${event}`);
    },
  };

  return { docker, trace, calls, events };
}

Deno.test(
  'Volumes.Release removes the workspace uppers and the snapshots no upper uses',
  async () => {
    const { docker, trace, calls, events } = releasing();

    assertEquals(
      await runWithTrace(trace, () =>
        Release.execute({ docker, projectId: 'cru', own: all, composeProject: project }),
      ),
      {
        removed: [`${project}_pgdata_seedupper`, 'ace-cru-default-1111aaaa_redis_seedbase'],
        notRemoved: [],
      },
    );

    assertEquals(
      calls.filter((argv) => argv[1] === 'rm'),
      [
        ['volume', 'rm', `${project}_pgdata_seedupper`],
        ['volume', 'rm', 'ace-cru-default-1111aaaa_redis_seedbase'],
      ],
    );

    assertEquals(events, [
      'Volumes.Release started',
      'Docker.ListVolumes started',
      'Docker.ListVolumes completed',
      'Projects.FetchComposeNameMatch started',
      'Projects.FetchComposeNameMatch completed',
      'Projects.FetchComposeNameMatch started',
      'Projects.FetchComposeNameMatch completed',
      'Docker.RemoveVolumes started',
      'Docker.RemoveVolumes completed',
      'Docker.RemoveVolumes started',
      'Docker.RemoveVolumes completed',
      'notice',
      'change',
      'Volumes.Release completed',
    ]);
  },
);

Deno.test(
  'Volumes.Release rejects with docker_inspect_failed before removing anything',
  async () => {
    const { docker, trace, calls, events } = releasing({ listFails: true });

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Release.execute({ docker, projectId: 'cru', own: all, composeProject: project }),
        ),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'docker_inspect_failed' }]);
    assertEquals(rejection.details?.stderr, 'daemon down');
    assertEquals(calls.length, 1);
    assertEquals(events, [
      'Volumes.Release started',
      'Docker.ListVolumes started',
      'Docker.ListVolumes rejected',
      'Volumes.Release rejected',
    ]);
  },
);

Deno.test('Volumes.Release names the volumes Docker refused to remove', async () => {
  const { docker, trace, calls, events } = releasing({
    undeletable: [`${project}_pgdata_seedupper`],
  });

  assertEquals(
    await runWithTrace(trace, () =>
      Release.execute({ docker, projectId: 'cru', own: all, composeProject: project }),
    ),
    {
      removed: ['ace-cru-default-1111aaaa_redis_seedbase'],
      notRemoved: [`${project}_pgdata_seedupper`],
    },
  );

  assertEquals(calls.filter((argv) => argv[1] === 'rm').length, 2);
  assertEquals(events, [
    'Volumes.Release started',
    'Docker.ListVolumes started',
    'Docker.ListVolumes completed',
    'Projects.FetchComposeNameMatch started',
    'Projects.FetchComposeNameMatch completed',
    'Projects.FetchComposeNameMatch started',
    'Projects.FetchComposeNameMatch completed',
    'Docker.RemoveVolumes started',
    'Docker.RemoveVolumes completed',
    'Docker.RemoveVolumes started',
    'Docker.RemoveVolumes completed',
    'notice',
    'change',
    'Volumes.Release completed',
  ]);
});

Deno.test(
  'Volumes.Release deletes only the snapshots of this checkout, and notes each one',
  async () => {
    const { docker, trace, calls } = releasing();
    const mine = 'ace-cru-default-1111aaaa';

    const run = (own: string[]) =>
      runWithTrace(trace, () =>
        Release.execute({
          docker,
          projectId: 'cru',
          own: (snapshots) =>
            Promise.resolve({
              own: new Set(
                snapshots.filter(({ stack }) => own.includes(stack)).map(({ name }) => name),
              ),
              gone: new Set<string>(),
            }),
          composeProject: project,
        }),
      );

    assertEquals((await run([])).removed, [`${project}_pgdata_seedupper`]);
    assertEquals(calls.filter((argv) => argv[1] === 'rm').length, 1);
    assertEquals(trace.report, {});

    await run([mine]);

    assertEquals(trace.report, {
      snapshotsDeleted: [{ snapshot: `${mine}_redis_seedbase`, stack: mine }],
    });
  },
);

Deno.test(
  'a snapshot whose checkout is gone is listed with its command, never deleted',
  async () => {
    const stack = 'ace-cru-default-1111aaaa';
    const calls: string[][] = [];
    const rows = [`mine\tbase\t\t${stack}\t\t/here`, `lost\tbase\t\t${stack}\t\t/moved`];

    const docker = {
      command: (argv: string[]) => {
        calls.push(argv);

        return Promise.resolve({ exitCode: 0, stdout: rows.join('\n'), stderr: '' });
      },
    } as unknown as Docker;

    const own = (snapshots: { name: string; checkout: string }[]) => {
      assertEquals(
        snapshots.map(({ name, checkout }) => [name, checkout]),
        [
          ['mine', '/here'],
          ['lost', '/moved'],
        ],
      );

      return Promise.resolve({ own: new Set(['mine']), gone: new Set(['lost']) });
    };

    assertEquals(await ListUnusedSnapshots.execute({ docker, projectId: 'cru', own, going: [] }), {
      own: ['mine'],
      unknown: [{ snapshot: 'lost', checkout: '/moved', command: 'docker volume rm lost' }],
    });

    await Release.execute({ docker, projectId: 'cru', own });

    assertEquals(
      calls.filter((argv) => argv[1] === 'rm'),
      [['volume', 'rm', 'mine']],
    );
  },
);

Deno.test('Volumes.ListUnusedSnapshots rejects with docker_inspect_failed', async () => {
  const { docker, trace, calls, events } = releasing({ listFails: true });

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        ListUnusedSnapshots.execute({ docker, projectId: 'cru', own: all, going: [] }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'docker_inspect_failed' }]);
  assertEquals(calls, [
    [
      'volume',
      'ls',
      '--filter',
      'label=dev.ace.seed-role',
      '--format',
      '{{.Name}}\t{{.Label "dev.ace.seed-role"}}\t{{.Label "dev.ace.seed-base"}}\t{{.Label "dev.ace.seed-stack"}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "dev.ace.seed-checkout"}}',
    ],
  ]);

  assertEquals(events, [
    'Volumes.ListUnusedSnapshots started',
    'Docker.ListVolumes started',
    'Docker.ListVolumes rejected',
    'Volumes.ListUnusedSnapshots rejected',
  ]);
});
