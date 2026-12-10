import { assertEquals } from '@std/assert';
import { formatNamedSettings } from '@/core/namedSettings.ts';

Deno.test('named settings keep their order and can omit values', () => {
  const settings = { SECOND: '2', FIRST: 'one' };

  assertEquals(formatNamedSettings('online', settings), 'online, SECOND=2, FIRST=one');
  assertEquals(formatNamedSettings('online', settings, false), 'online, SECOND, FIRST');
  assertEquals(formatNamedSettings(null, settings), 'SECOND=2, FIRST=one');
  assertEquals(formatNamedSettings(null, {}), null);
  assertEquals(formatNamedSettings('', {}), '');
});
