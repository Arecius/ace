import { assertEquals, assertRejects } from '@std/assert';
import { until, within } from './helpers/deadline.ts';

Deno.test('a wait that never ends fails and says what it waited for', async () => {
  assertEquals(await within('a value', Promise.resolve(1)), 1);

  await assertRejects(
    () => within('the lock', new Promise(() => {}), 20),
    Error,
    'gave up after 20 ms waiting for the lock',
  );

  await assertRejects(
    () => until('a notice', () => false, 20),
    Error,
    'gave up after 20 ms waiting for a notice',
  );
});
