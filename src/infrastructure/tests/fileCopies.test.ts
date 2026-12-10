import { assertEquals } from '@std/assert';
import { linkRefused, linkTarget } from '@/infrastructure/fileCopies.ts';

Deno.test('a link to a definition file is relative to the folder it is in', () => {
  assertEquals(
    linkTarget('/a/shop/deploy/compose.yaml', '/a/spaces/feature/deploy/compose.yaml'),
    '../../../shop/deploy/compose.yaml',
  );
});

Deno.test('only a refusal of links is answered with a copy', () => {
  const windows = Object.assign(new Error('privilege not held'), { code: 'EPERM' });

  assertEquals(linkRefused(new Deno.errors.PermissionDenied()), true);
  assertEquals(linkRefused(new Deno.errors.NotSupported()), true);
  assertEquals(linkRefused(windows), true);
  assertEquals(linkRefused(new Deno.errors.NotFound()), false);
  assertEquals(linkRefused(new Deno.errors.NotCapable()), false);
  assertEquals(linkRefused(new TypeError('defect')), false);
});
