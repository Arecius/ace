import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { Select } from '@/workspaces/operations/select.ts';
import { FetchBrokenLinks } from '@/workspaces/operations/fetchBrokenLinks.ts';
import { withProject } from './fakes.ts';

Deno.test('Workspaces.FetchBrokenLinks distinguishes healthy, missing and broken definitions', () =>
  withProject(async ({ primary, feature, root }) => {
    const { manifest } = await Select.execute({ directory: primary });
    const context = { manifest, projectRoot: primary, workspaceRoot: feature };
    const source = join(primary, 'compose.yaml');
    const destination = join(feature, 'compose.yaml');

    await Deno.writeTextFile(source, 'services: {}\n');

    assertEquals(await FetchBrokenLinks.execute(context), null);

    await Deno.symlink(source, destination);

    assertEquals(await FetchBrokenLinks.execute(context), null);

    await Deno.remove(destination);
    await Deno.symlink(join(root, 'old-checkout', 'compose.yaml'), destination);

    assertEquals(await FetchBrokenLinks.execute(context), {
      worktrees: [],
      definitions: [{ source, destination, link: true }],
    });
  }),
);
