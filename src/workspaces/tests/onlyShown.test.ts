import { assertEquals } from '@std/assert';
import { onlyShown } from '@/workspaces/lib/onlyShown.ts';
import type { PrunedStack } from '@/workspaces/operations/prune.ts';

Deno.test('onlyShown retains only objects still present and skips changed stacks', () => {
  const shown: PrunedStack = {
    composeProject: 'one',
    owner: 'unknown',
    folder: null,
    containers: [],
    networks: ['old', 'kept'],
    volumes: [],
    images: [],
  };

  const current: PrunedStack = { ...shown, networks: ['kept', 'new'] };
  assertEquals(onlyShown([shown], [current]), {
    stacks: [{ ...shown, networks: ['kept'] }],
    skipped: [],
  });

  assertEquals(onlyShown([shown], [{ ...current, folder: '/changed' }]), {
    stacks: [],
    skipped: ['one'],
  });
});
