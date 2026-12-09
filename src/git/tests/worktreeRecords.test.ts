import { assertEquals } from '@std/assert';
import { dirname, join } from '@std/path';
import { FetchIsLinkedWorktree } from '@/git/operations/fetchIsLinkedWorktree.ts';
import { FetchLocalSetting } from '@/git/operations/fetchLocalSetting.ts';
import { FetchWorktreeRecord } from '@/git/operations/fetchWorktreeRecord.ts';
import { ListCheckoutsBehind } from '@/git/operations/listCheckoutsBehind.ts';
import { ListRecordedWorktrees } from '@/git/operations/listRecordedWorktrees.ts';

// Git's files for a repository `shop` and its worktree `spaces/feature`, written by hand.
async function layout(run: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: 'links-' }));
  const record = join(root, 'shop', '.git', 'worktrees', 'feature');
  const folder = join(root, 'spaces', 'feature');

  try {
    await Deno.mkdir(record, { recursive: true });
    await Deno.mkdir(folder, { recursive: true });
    await Deno.writeTextFile(join(record, 'commondir'), '../..\n');
    await Deno.writeTextFile(join(record, 'gitdir'), `${join(folder, '.git')}\n`);
    await Deno.writeTextFile(join(folder, '.git'), `gitdir: ${record}\n`);
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const recordOf = (root: string, repository = 'shop', folder = 'spaces/feature') =>
  FetchWorktreeRecord.execute({ repository: join(root, repository), folder: join(root, folder) });

const behind = (folder: string) => ListCheckoutsBehind.execute({ folder });

async function repositoryAt(path: string): Promise<void> {
  await Deno.mkdir(join(path, '.git'), { recursive: true });
}

Deno.test('a worktree both links name is recorded by its repository', async () => {
  await layout(async (root) => {
    const folder = join(root, 'spaces', 'feature');

    assertEquals(await recordOf(root), {
      folder,
      linked: true,
      recorded: folder,
      recordedPresent: true,
    });

    assertEquals(await behind(folder), [join(root, 'shop')]);
    assertEquals(await FetchIsLinkedWorktree.execute({ folder }), true);

    assertEquals(await ListRecordedWorktrees.execute({ checkout: join(root, 'shop') }), [folder]);
  });
});

Deno.test('it still is once the repository moved, with its link gone', async () => {
  await layout(async (root) => {
    const folder = join(root, 'spaces', 'feature');

    await Deno.rename(join(root, 'shop'), join(root, 'store'));

    assertEquals(await recordOf(root, 'store'), {
      folder,
      linked: false,
      recorded: folder,
      recordedPresent: true,
    });

    assertEquals(await behind(folder), []);
    // A `.git` that names nothing that is there still marks a linked worktree.
    assertEquals(await FetchIsLinkedWorktree.execute({ folder }), true);
  });
});

Deno.test('another repository has no record of it, and a copy reads the original', async () => {
  await layout(async (root) => {
    await repositoryAt(join(root, 'other'));
    await Deno.mkdir(join(root, 'spaces', 'copy'));
    await Deno.copyFile(
      join(root, 'spaces', 'feature', '.git'),
      join(root, 'spaces', 'copy', '.git'),
    );

    assertEquals(await recordOf(root, 'other'), null);

    assertEquals(await recordOf(root, 'shop', 'spaces/copy'), {
      folder: join(root, 'spaces', 'copy'),
      linked: true,
      recorded: join(root, 'spaces', 'feature'),
      recordedPresent: true,
    });

    assertEquals(await ListRecordedWorktrees.execute({ checkout: join(root, 'other') }), []);
  });
});

Deno.test('a submodule is no linked worktree', async () => {
  await layout(async (root) => {
    const module = join(root, 'shop', '.git', 'modules', 'api');
    const checkout = join(root, 'shop', 'api');

    await Deno.mkdir(module, { recursive: true });
    await Deno.mkdir(checkout, { recursive: true });
    await Deno.writeTextFile(join(checkout, '.git'), `gitdir: ${dirname(module)}/api\n`);

    assertEquals(await behind(checkout), []);
    assertEquals(await FetchIsLinkedWorktree.execute({ folder: checkout }), false);
    assertEquals(await FetchIsLinkedWorktree.execute({ folder: join(root, 'shop') }), false);
  });
});

Deno.test(
  'Git.FetchLocalSetting reads the configuration of the repository around a folder',
  async () => {
    await layout(async (root) => {
      await Deno.writeTextFile(
        join(root, 'shop', '.git', 'config'),
        '[core]\n\tbare = false\n[ace]\n\tworkspacesRoot = "../spaces"\n',
      );

      const read = (directory: string, key = 'workspacesRoot') =>
        FetchLocalSetting.execute({ directory, section: 'ace', key });

      assertEquals(await read(join(root, 'shop')), '../spaces');
      assertEquals(await read(join(root, 'spaces', 'feature')), '../spaces');
      assertEquals(await read(join(root, 'shop'), 'other'), null);
      assertEquals(await read(join(root, 'spaces')), null);
    });
  },
);
