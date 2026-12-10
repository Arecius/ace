import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { FetchWorktreeRecord } from '@/git/operations/fetchWorktreeRecord.ts';
import { ownWorktree } from '@/workspaces/lib/ownWorktree.ts';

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

const asked = async (
  root: string,
  repository = 'shop',
  folder = 'spaces/feature',
  place = 'spaces/feature',
) =>
  ownWorktree(
    await FetchWorktreeRecord.execute({
      repository: join(root, repository),
      folder: join(root, folder),
    }),
    place,
  );

async function repositoryAt(path: string): Promise<void> {
  await Deno.mkdir(join(path, '.git'), { recursive: true });
}

Deno.test('a worktree both links name is the repository its own', async () => {
  await layout(async (root) => {
    assertEquals(await asked(root), { broken: false });
  });
});

Deno.test('it still is once the repository moved, with a broken link', async () => {
  await layout(async (root) => {
    await Deno.rename(join(root, 'shop'), join(root, 'store'));

    assertEquals(await asked(root, 'store'), { broken: true });
  });
});

Deno.test('it still is once both moved, by the place the worktree kept', async () => {
  await layout(async (root) => {
    await Deno.rename(join(root, 'shop'), join(root, 'store'));
    await Deno.mkdir(join(root, 'elsewhere'));
    await Deno.rename(join(root, 'spaces'), join(root, 'elsewhere', 'spaces'));

    assertEquals(await asked(root, 'store', 'elsewhere/spaces/feature'), { broken: true });

    await Deno.rename(
      join(root, 'elsewhere', 'spaces', 'feature'),
      join(root, 'elsewhere', 'spaces', 'renamed'),
    );

    assertEquals(await asked(root, 'store', 'elsewhere/spaces/renamed', 'spaces/renamed'), null);
  });
});

Deno.test('it is not another repository its own, nor a copy of it', async () => {
  await layout(async (root) => {
    await repositoryAt(join(root, 'other'));
    await Deno.mkdir(join(root, 'spaces', 'copy'));
    await Deno.copyFile(
      join(root, 'spaces', 'feature', '.git'),
      join(root, 'spaces', 'copy', '.git'),
    );

    assertEquals(await asked(root, 'other'), null);
    assertEquals(await asked(root, 'shop', 'spaces/copy'), null);
  });
});
