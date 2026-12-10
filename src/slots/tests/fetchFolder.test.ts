import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { FetchFolder } from '@/slots/operations/fetchFolder.ts';
import { slotsDir } from '../../../tests/helpers/testRoot.ts';

Deno.test('Slots.FetchFolder gives the folder ACE_SLOTS_DIR names', async () => {
  assertEquals(await FetchFolder.execute({}), slotsDir);
  assertEquals(await FetchFolder.execute({ socket: 'r-0123abcd.sock' }), slotsDir);
});

Deno.test('Slots.FetchFolder rejects a socket that does not fit in the folder', async () => {
  const refused = await assertRejects(
    () => FetchFolder.execute({ socket: `${'r'.repeat(120)}.sock` }),
    Rejection,
  );

  assertEquals(refused.errors, [{ id: 'slot_pool_unusable', reason: 'path_too_long' }]);
});
