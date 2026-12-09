import { assertEquals } from '@std/assert';
import { newestCreation } from '@/core/newestCreation.ts';

Deno.test('newestCreation: the newest readable creation time, or null', () => {
  assertEquals(
    newestCreation(['2026-09-01T00:00:00Z', '2026-10-27T12:00:00Z']),
    '2026-10-27T12:00:00.000Z',
  );

  assertEquals(newestCreation(['2026-10-26T12:00:00Z', undefined]), '2026-10-26T12:00:00.000Z');
  assertEquals(newestCreation([undefined, 'not a date']), null);
  assertEquals(newestCreation([]), null);
});
