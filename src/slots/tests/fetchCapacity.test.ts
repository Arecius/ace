import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { FetchCapacity } from '@/slots/operations/fetchCapacity.ts';
import { FetchHeld } from '@/slots/operations/fetchHeld.ts';
import { dockerAnswering } from '../../docker/tests/dockerAnswering.ts';
import { slotsDir } from '../../../tests/helpers/testRoot.ts';

const engine = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
  stdout: '{"cpus":8,"memoryBytes":17179869184}\n',
  stderr: '',
  truncated: false,
};

Deno.test(
  'Slots.FetchCapacity gives three quarters of the engine cpus and its memory',
  async () => {
    Deno.env.delete('ACE_HOST_CPUS');
    const { docker, requests } = dockerAnswering(() => engine);

    assertEquals(await FetchCapacity.execute({ docker }), { cpus: 6, memoryBytes: 17179869184 });
    assertEquals(
      requests.map(({ argv }) => argv),
      [['info', '--format', '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}}}']],
    );
  },
);

Deno.test('Slots.FetchCapacity rejects an ACE_HOST_CPUS that is not above zero', async () => {
  Deno.env.set('ACE_HOST_CPUS', '0');

  try {
    const { docker } = dockerAnswering(() => engine);
    const refused = await assertRejects(() => FetchCapacity.execute({ docker }), Rejection);

    assertEquals(refused.errors, [{ id: 'host_cpus_invalid' }]);
  } finally {
    Deno.env.delete('ACE_HOST_CPUS');
  }
});

Deno.test('Slots.FetchHeld gives nothing held in an empty pool', async () => {
  assertEquals(await FetchHeld.execute({ dir: slotsDir }), { cpus: 0, memoryBytes: 0 });
});

Deno.test('Slots.FetchHeld rejects a pool folder it cannot read', async () => {
  const file = `${slotsDir}-file`;
  await Deno.writeTextFile(file, '');

  try {
    const refused = await assertRejects(() => FetchHeld.execute({ dir: file }), Rejection);

    assertEquals(refused.errors, [{ id: 'slot_pool_unusable' }]);
  } finally {
    await Deno.remove(file);
  }
});
