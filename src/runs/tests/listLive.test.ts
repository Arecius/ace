import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { ListLive } from '@/runs/operations/listLive.ts';
import { Open } from '@/runs/operations/open.ts';
import { dockerAnswering } from '../../docker/tests/dockerAnswering.ts';
import { slotsDir } from '../../../tests/helpers/testRoot.ts';

const answered = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
  stdout: '',
  stderr: '',
  truncated: false,
};

Deno.test('Runs.ListLive finds the runs of the project whose owner lives', async () => {
  const owner = await Open.execute({
    registration: { project: 'shop-main', task: 'test', cancel: () => {} },
  });

  const other = await Open.execute({
    registration: { project: 'shop-other', task: 'lint', cancel: () => {} },
  });

  try {
    const { docker, requests } = dockerAnswering(() => answered);

    assertEquals(await ListLive.execute({ docker, project: 'shop-main' }), [
      { path: owner.path, task: 'test' },
    ]);

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        [
          'ps',
          '--all',
          '--quiet',
          '--filter',
          'label=com.docker.compose.project=shop-main',
          '--filter',
          'label=dev.ace.operation',
        ],
      ],
    );
  } finally {
    await owner.close(false);
    await other.close(false);
  }
});

Deno.test('Runs.ListLive rejects a record of the project it cannot read', async () => {
  await Deno.mkdir(slotsDir, { recursive: true });
  const record = join(slotsDir, `r-0123abcd.sock.${encodeURIComponent('shop-main')}.json`);
  await Deno.writeTextFile(record, '{');

  try {
    const { docker } = dockerAnswering(() => answered);

    const refused = await assertRejects(
      () => ListLive.execute({ docker, project: 'shop-main' }),
      Rejection,
    );

    assertEquals(refused.errors, [{ id: 'run_owner_invalid' }]);
  } finally {
    await Deno.remove(record);
  }
});
