import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { Release } from '@/volumes/operations/release.ts';

const project = 'ace-cru-feature-2222bbbb';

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
    emit: ({ event }) => {
      events.push(event as string);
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
        Release.execute({ docker, projectId: 'cru', composeProject: project }),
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

    assertEquals(events, ['started', 'completed']);
  },
);

Deno.test(
  'Volumes.Release rejects with docker_inspect_failed before removing anything',
  async () => {
    const { docker, trace, calls, events } = releasing({ listFails: true });

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Release.execute({ docker, projectId: 'cru', composeProject: project }),
        ),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'docker_inspect_failed' }]);
    assertEquals(rejection.details?.stderr, 'daemon down');
    assertEquals(calls.length, 1);
    assertEquals(events, ['started', 'rejected']);
  },
);

Deno.test('Volumes.Release names the volumes Docker refused to remove', async () => {
  const { docker, trace, calls, events } = releasing({
    undeletable: [`${project}_pgdata_seedupper`],
  });

  assertEquals(
    await runWithTrace(trace, () =>
      Release.execute({ docker, projectId: 'cru', composeProject: project }),
    ),
    {
      removed: ['ace-cru-default-1111aaaa_redis_seedbase'],
      notRemoved: [`${project}_pgdata_seedupper`],
    },
  );

  assertEquals(calls.filter((argv) => argv[1] === 'rm').length, 2);
  assertEquals(events, ['started', 'completed']);
});
