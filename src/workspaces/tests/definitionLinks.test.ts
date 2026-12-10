import { assertEquals } from '@std/assert';
import { mirrors } from '@/workspaces/lib/definitionLinks.ts';

const folders = { workspaceRoot: '/a/spaces/feature', projectDirectory: '/a/shop' };

Deno.test('a link mirrors the project when it leads to the same place in it', () => {
  const path = '/a/spaces/feature/compose.yaml';

  assertEquals(mirrors(path, '../../shop/compose.yaml', folders), true);
  assertEquals(mirrors(path, '/a/shop/compose.yaml', folders), true);
  assertEquals(mirrors(path, '../../shop/other.yaml', folders), false);
  assertEquals(mirrors(path, '../../store/compose.yaml', folders), false);
});
