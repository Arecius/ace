import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { FetchRepositoryPlace } from '@/git/operations/fetchRepositoryPlace.ts';

async function inFolder(run: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.realPath(await Deno.makeTempDir({ prefix: 'place-' }));

  try {
    await Deno.mkdir(join(root, 'acme', 'services', 'api'), { recursive: true });
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test(
  'Git.FetchRepositoryPlace: a folder with `.git` is the top of its repository',
  async () => {
    await inFolder(async (root) => {
      await Deno.mkdir(join(root, 'acme', '.git'));

      assertEquals(await FetchRepositoryPlace.execute({ folder: join(root, 'acme') }), {
        top: join(root, 'acme'),
        projectPath: '',
      });
    });
  },
);

Deno.test(
  'Git.FetchRepositoryPlace: a folder below the top has its path from the top',
  async () => {
    await inFolder(async (root) => {
      await Deno.mkdir(join(root, 'acme', '.git'));

      assertEquals(
        await FetchRepositoryPlace.execute({ folder: join(root, 'acme', 'services', 'api') }),
        {
          top: join(root, 'acme'),
          projectPath: join('services', 'api'),
        },
      );
    });
  },
);

Deno.test(
  'Git.FetchRepositoryPlace: a `.git` file, as a linked worktree has, marks the top too',
  async () => {
    await inFolder(async (root) => {
      await Deno.writeTextFile(join(root, 'acme', '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');

      assertEquals(
        await FetchRepositoryPlace.execute({ folder: join(root, 'acme', 'services', 'api') }),
        {
          top: join(root, 'acme'),
          projectPath: join('services', 'api'),
        },
      );
    });
  },
);

Deno.test('Git.FetchRepositoryPlace: the nearest `.git` up wins over one further up', async () => {
  await inFolder(async (root) => {
    await Deno.mkdir(join(root, 'acme', '.git'));
    await Deno.mkdir(join(root, 'acme', 'services', '.git'));

    assertEquals(
      await FetchRepositoryPlace.execute({ folder: join(root, 'acme', 'services', 'api') }),
      {
        top: join(root, 'acme', 'services'),
        projectPath: 'api',
      },
    );
  });
});

Deno.test('Git.FetchRepositoryPlace: a folder in no repository has no place', async () => {
  await inFolder(async (root) => {
    assertEquals(
      await FetchRepositoryPlace.execute({ folder: join(root, 'acme', 'services', 'api') }),
      null,
    );
  });
});
