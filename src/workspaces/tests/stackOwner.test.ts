import { assertEquals } from '@std/assert';
import { FetchStackOwner } from '@/workspaces/operations/fetchStackOwner.ts';

const root = '/work/shop-workspaces';
const held = new Set(['feature']);

const owner = (stack: string, workingDirectories: string[], project = 'shop') =>
  FetchStackOwner.execute({
    project,
    stack,
    workingDirectories,
    workspacesRoot: root,
    heldFolders: held,
  });

Deno.test('Workspaces.FetchStackOwner: no container means unknown, whatever the name', async () => {
  assertEquals(await owner('ace-shop-gone-12345678', []), 'unknown');
  assertEquals(await owner('ace-other-gone-12345678', []), 'foreign');
  assertEquals(await owner('ace-proxy', [], 'proxy'), 'foreign');
});

Deno.test(
  'Workspaces.FetchStackOwner: containers from a gone workspace folder under the root are a leftover',
  async () => {
    assertEquals(
      await owner('ace-shop-gone-12345678', [`${root}/gone`, `${root}/gone`]),
      'leftover',
    );

    assertEquals(await owner('ace-shop-gone-12345678', [`${root}/gone/sub`]), 'leftover');
  },
);

Deno.test('Workspaces.FetchStackOwner: everything else with containers is foreign', async () => {
  // A folder that holds a workspace, a folder outside the root, the root itself, mixed folders.
  assertEquals(await owner('ace-shop-feature-12345678', [`${root}/feature`]), 'foreign');
  assertEquals(
    await owner('ace-shop-gone-12345678', ['/elsewhere/shop-workspaces/gone']),
    'foreign',
  );

  assertEquals(await owner('ace-shop-gone-12345678', [root]), 'foreign');
  assertEquals(await owner('ace-shop-gone-12345678', [`${root}/gone`, `${root}/other`]), 'foreign');

  // shop-admin's stack, from its own workspaces folder, is never shop's; nor is a folder whose
  // name is not the workspace part of the stack name.
  assertEquals(
    await owner('ace-shop-admin-gone-12345678', ['/work/shop-admin-workspaces/gone']),
    'foreign',
  );

  assertEquals(await owner('ace-shop-admin-gone-12345678', [`${root}/gone`]), 'foreign');
});

Deno.test(
  "Workspaces.FetchStackOwner: another checkout's stack is foreign, containers or none",
  async () => {
    const others = {
      stacks: new Set(['ace-shop-gone-12345678']),
      shared: true,
      recorded: new Set<string>(),
    };

    const seen = (workingDirectories: string[]) =>
      FetchStackOwner.execute({
        project: 'shop',
        stack: 'ace-shop-gone-12345678',
        workingDirectories,
        workspacesRoot: root,
        heldFolders: held,
        others,
      });

    assertEquals(await seen([`${root}/gone`]), 'foreign');
    assertEquals(await seen([]), 'foreign');
  },
);

Deno.test(
  'Workspaces.FetchStackOwner: in a shared folder only what this checkout records is its leftover',
  async () => {
    const seen = (recorded: string[]) =>
      FetchStackOwner.execute({
        project: 'shop',
        stack: 'ace-shop-gone-12345678',
        workingDirectories: [`${root}/gone`],
        workspacesRoot: root,
        heldFolders: held,
        others: { stacks: new Set<string>(), shared: true, recorded: new Set(recorded) },
      });

    assertEquals(await seen(['gone']), 'leftover');
    assertEquals(await seen([]), 'foreign');
  },
);
