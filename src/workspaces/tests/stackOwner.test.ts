import { assertEquals } from '@std/assert';
import { newestCreation, stackOwner } from '@/workspaces/lib/stackOwner.ts';

const root = '/work/shop-workspaces';
const held = new Set(['feature']);

const owner = (stack: string, workingDirectories: string[], project = 'shop') =>
  stackOwner({ project, stack, workingDirectories, workspacesRoot: root, heldFolders: held });

Deno.test('stackOwner: no container means unknown, whatever the name', () => {
  assertEquals(owner('ace-shop-gone-12345678', []), 'unknown');
  assertEquals(owner('ace-other-gone-12345678', []), 'foreign');
});

Deno.test(
  'stackOwner: containers from a gone workspace folder under the root are a leftover',
  () => {
    assertEquals(owner('ace-shop-gone-12345678', [`${root}/gone`, `${root}/gone`]), 'leftover');
    assertEquals(owner('ace-shop-gone-12345678', [`${root}/gone/sub`]), 'leftover');
  },
);

Deno.test('stackOwner: everything else with containers is foreign', () => {
  // A folder that holds a workspace, a folder outside the root, the root itself, mixed folders.
  assertEquals(owner('ace-shop-feature-12345678', [`${root}/feature`]), 'foreign');
  assertEquals(owner('ace-shop-gone-12345678', ['/elsewhere/shop-workspaces/gone']), 'foreign');
  assertEquals(owner('ace-shop-gone-12345678', [root]), 'foreign');
  assertEquals(owner('ace-shop-gone-12345678', [`${root}/gone`, `${root}/other`]), 'foreign');

  // shop-admin's stack, from its own workspaces folder, is never shop's; nor is a folder whose
  // name is not the workspace part of the stack name.
  assertEquals(
    owner('ace-shop-admin-gone-12345678', ['/work/shop-admin-workspaces/gone']),
    'foreign',
  );

  assertEquals(owner('ace-shop-admin-gone-12345678', [`${root}/gone`]), 'foreign');
});

Deno.test('newestCreation: the newest readable creation time, or null', () => {
  assertEquals(
    newestCreation(['2026-09-01T00:00:00Z', '2026-10-27T12:00:00Z']),
    '2026-10-27T12:00:00.000Z',
  );

  assertEquals(newestCreation(['2026-10-26T12:00:00Z', undefined]), '2026-10-26T12:00:00.000Z');
  assertEquals(newestCreation([undefined, 'not a date']), null);
  assertEquals(newestCreation([]), null);
});

Deno.test("stackOwner: another checkout's stack is foreign, containers or none", () => {
  const others = {
    stacks: new Set(['ace-shop-gone-12345678']),
    shared: true,
    recorded: new Set<string>(),
  };

  const seen = (workingDirectories: string[]) =>
    stackOwner({
      project: 'shop',
      stack: 'ace-shop-gone-12345678',
      workingDirectories,
      workspacesRoot: root,
      heldFolders: held,
      others,
    });

  assertEquals(seen([`${root}/gone`]), 'foreign');
  assertEquals(seen([]), 'foreign');
});

Deno.test('stackOwner: in a shared folder only what this checkout records is its leftover', () => {
  const seen = (recorded: string[]) =>
    stackOwner({
      project: 'shop',
      stack: 'ace-shop-gone-12345678',
      workingDirectories: [`${root}/gone`],
      workspacesRoot: root,
      heldFolders: held,
      others: { stacks: new Set<string>(), shared: true, recorded: new Set(recorded) },
    });

  assertEquals(seen(['gone']), 'leftover');
  assertEquals(seen([]), 'foreign');
});
