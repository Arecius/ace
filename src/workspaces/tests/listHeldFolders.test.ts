import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { ListHeldFolders } from '@/workspaces/operations/listHeldFolders.ts';
import { withProject } from './fakes.ts';

Deno.test('Workspaces.ListHeldFolders includes markers and checkout folders in name order', () =>
  withProject(async ({ primary, workspaces }) => {
    const selected = await Select.execute({ directory: primary });
    const input = { manifest: selected.manifest, projectRoot: primary };

    for (const folder of ['zulu', 'alpha', 'empty']) {
      await Deno.mkdir(join(workspaces, folder));
    }

    await Deno.writeTextFile(join(workspaces, 'zulu', '.git'), 'broken pointer');
    await Deno.mkdir(join(workspaces, 'alpha', '.ace'));
    await Deno.writeTextFile(join(workspaces, 'alpha', '.ace', 'workspace.json'), 'invalid marker');

    assertEquals(await ListHeldFolders.execute(input), ['alpha', 'feature', 'zulu']);
  }),
);

Deno.test('Workspaces.ListHeldFolders distinguishes an absent, invalid or unreadable root', () =>
  withProject(async ({ primary, workspaces }) => {
    const { manifest } = await Select.execute({ directory: primary });
    const input = { manifest, projectRoot: primary };

    if ((await Deno.stat(workspaces)).uid) {
      await Deno.chmod(workspaces, 0o000);

      const unreadable = await assertRejects(() => ListHeldFolders.execute(input), Rejection);

      assertEquals(unreadable.errors, [{ id: 'permission_required' }]);
      await Deno.chmod(workspaces, 0o755);
    }

    await Deno.remove(workspaces, { recursive: true });
    assertEquals(await ListHeldFolders.execute(input), []);

    await Deno.writeTextFile(workspaces, 'not a folder');

    const invalid = await assertRejects(() => ListHeldFolders.execute(input), Rejection);

    assertEquals(invalid.errors, [{ id: 'workspace_marker_invalid' }]);
  }),
);
