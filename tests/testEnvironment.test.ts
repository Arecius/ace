// The preload keeps a test off the folders Ace shares across a machine or a user.
import { assert, assertEquals } from '@std/assert';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';
import { proxyRuntimeDir } from '@/stacks/lib/proxyDir.ts';
import { testRoot } from './helpers/testRoot.ts';

Deno.test('the slot and proxy folders of a test file are its own, under the test root', () => {
  assertEquals(Deno.env.get('XDG_RUNTIME_DIR'), undefined);
  assert(slotPoolDir().startsWith(`${testRoot}/s-`), slotPoolDir());
  assert(proxyRuntimeDir().startsWith(`${testRoot}/p-`), proxyRuntimeDir());
});
