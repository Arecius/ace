import { assertEquals } from '@std/assert';
import { configValue } from '@/infrastructure/gitConfig.ts';

const read = (text: string) => configValue(text, 'ace', 'workspacesRoot');

Deno.test('configValue reads what git config writes, whatever the case of the names', () => {
  assertEquals(read('[core]\n\tbare = false\n[ace]\n\tworkspacesRoot = ../shop-b\n'), '../shop-b');
  assertEquals(read('[ACE]\n  WorkspacesRoot=../x\n'), '../x');
  assertEquals(
    read('[ace]\n\tworkspacesroot = "../with # and ; in it"\n'),
    '../with # and ; in it',
  );

  assertEquals(read('[ace]\n\tworkspacesroot = ../a\\\\b # note\n'), '../a\\b');
});

Deno.test('configValue takes the last value, and none from other sections', () => {
  assertEquals(read('[ace]\nworkspacesRoot = a\n[ace]\nworkspacesRoot = b\n'), 'b');
  assertEquals(read('[ace "other"]\nworkspacesRoot = a\n'), null);
  assertEquals(read('[other]\nworkspacesRoot = a\n; [ace]\n'), null);
  assertEquals(read('[ace]\nworkspacesRoot =\n'), null);
  assertEquals(read(''), null);
});
