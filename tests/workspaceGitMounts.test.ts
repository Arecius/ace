import { assertEquals } from '@std/assert';
import { join, relative } from '@std/path';
import { alternateObjectDirectories } from '@/stacks/queries/alternateObjectDirectories.ts';
import { testRoot } from './helpers/testRoot.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import {
  createNestedRepositoryProject,
  createRepositoryProject,
  git,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

function fileArguments(argv: string[]): string[] {
  return argv.flatMap((entry, index) => (argv[index - 1] === '-f' ? [entry] : []));
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await Deno.readTextFile(path));
}

// A named workspace's `.git` is a file naming a folder in the primary checkout, which a container
// mounting only the workspace cannot reach; Ace mounts that Git directory read-only at its path.
Deno.test(
  'a service mounting a named workspace gets the primary Git directory read-only',
  async () => {
    const { base, project } = await createRepositoryProject('git-mounts');
    const workspace = join(base, 'shop-workspaces', 'feature');
    const overlay = join(workspace, '.ace', 'git-mounts.json');
    const gitDirectory = join(project, '.git');

    const stack = fakeStack({ binds: { web: [workspace] } });

    const named = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(stack.runner),
    });

    assertEquals(named.code, 0, named.stdout);

    const up = stack.requests.find(
      (request) => composeTail(request.argv)[0] === 'up' && request.cwd === workspace,
    );

    assertEquals(fileArguments(up?.argv ?? []), [join(workspace, 'compose.yaml'), overlay]);

    assertEquals(await readJson(overlay), {
      services: {
        web: {
          volumes: [{ type: 'bind', source: gitDirectory, target: gitDirectory, read_only: true }],
        },
      },
    });

    // The default workspace has a real `.git` folder: nothing to add, and nothing is written.
    const primary = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: withRealGit(fakeStack({ binds: { web: [project] } }).runner),
    });

    assertEquals(primary.code, 0, primary.stdout);
    assertEquals(await Deno.stat(join(project, '.ace')).catch(() => null), null);
  },
);

Deno.test(
  'only a bind holding the worktree root gets its Git directory, and a stale overlay goes',
  async () => {
    const { base, project } = await createNestedRepositoryProject('git-mounts-nested');
    const workspace = join(base, 'shop-workspaces', 'feature');
    const overlay = join(workspace, '.ace', 'git-mounts.json');
    const gitDirectory = join(project, 'app', '.git');

    const first = fakeStack({
      binds: { web: [join(workspace, 'app')], store: [join(workspace, 'app', 'sub')] },
    });

    const created = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(first.runner),
    });

    assertEquals(created.code, 0, created.stdout);

    assertEquals(await readJson(overlay), {
      services: {
        web: {
          volumes: [{ type: 'bind', source: gitDirectory, target: gitDirectory, read_only: true }],
        },
      },
    });

    // Without a bind on the worktree the overlay is removed and no longer passed to Compose.
    const second = fakeStack();

    const down = await runAce({
      args: ['down', '-w', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(second.runner),
    });

    assertEquals(down.code, 0, down.stdout);
    assertEquals(await Deno.stat(overlay).catch(() => null), null);

    const composeDown = second.requests.find((request) => composeTail(request.argv)[0] === 'down');

    assertEquals(fileArguments(composeDown?.argv ?? []), [join(workspace, 'compose.yaml')]);
  },
);

Deno.test(
  'alternate object directories resolve absolute, relative, nested, cycles and duplicates',
  async () => {
    const root = await Deno.makeTempDir({ dir: testRoot, prefix: 'alternates-' });

    try {
      const objects = join(root, 'objects');
      const first = join(root, 'first');
      const second = join(root, 'second');

      for (const directory of [objects, first, second]) {
        await Deno.mkdir(join(directory, 'info'), { recursive: true });
      }

      await Deno.writeTextFile(
        join(objects, 'info', 'alternates'),
        `# comment\n\n${first}\n${relative(objects, second)}\n${first}\n`,
      );

      await Deno.writeTextFile(join(first, 'info', 'alternates'), `${relative(first, second)}\n`);
      await Deno.writeTextFile(join(second, 'info', 'alternates'), `${objects}\n`);
      assertEquals(await alternateObjectDirectories(objects), [first, second]);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('missing alternate directories are skipped with a warning', async () => {
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: 'alternates-missing-' });

  try {
    await Deno.mkdir(join(root, 'info'));
    await Deno.writeTextFile(join(root, 'info', 'alternates'), '../missing\n');
    const warnings: string[] = [];
    assertEquals(await alternateObjectDirectories(root, (warning) => warnings.push(warning)), []);
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0].includes('missing'), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const named of [false, true]) {
  Deno.test(
    `alternates are mounted read-only for the ${named ? 'named' : 'default'} workspace`,
    async () => {
      const { base, project } = await createRepositoryProject(`alternates-${named}`);
      const alternate = join(base, 'pool');
      await Deno.mkdir(alternate);
      await Deno.writeTextFile(
        join(project, '.git', 'objects', 'info', 'alternates'),
        `${alternate}\n`,
      );

      const workspace = named ? join(base, 'shop-workspaces', 'feature') : project;
      const stack = fakeStack({ binds: { web: [workspace] } });

      const result = await runAce({
        args: ['up', ...(named ? ['-w', 'feature'] : []), '--json'],
        cwd: project,
        runner: withRealGit(stack.runner),
      });

      assertEquals(result.code, 0, result.stdout);
      const overlay = join(workspace, '.ace', 'git-mounts.json');
      const directories = [...(named ? [join(project, '.git')] : []), alternate];
      assertEquals(await readJson(overlay), {
        services: {
          web: {
            volumes: directories.map((directory) => ({
              type: 'bind',
              source: directory,
              target: directory,
              read_only: true,
            })),
          },
        },
      });

      const up = stack.requests.find((request) => composeTail(request.argv)[0] === 'up');
      assertEquals(fileArguments(up?.argv ?? []), [join(workspace, 'compose.yaml'), overlay]);
    },
  );
}

Deno.test(
  'an alternate inside a repository bind still needs its absolute container path',
  async () => {
    const { project } = await createRepositoryProject('alternates-contained');
    const alternate = join(project, 'pool');
    await Deno.mkdir(alternate);
    await Deno.writeTextFile(
      join(project, '.git', 'objects', 'info', 'alternates'),
      `${alternate}\n`,
    );

    const stack = fakeStack({ binds: { web: [project] } });

    const result = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: withRealGit(stack.runner),
    });

    assertEquals(result.code, 0, result.stdout);
    assertEquals(await readJson(join(project, '.ace', 'git-mounts.json')), {
      services: {
        web: { volumes: [{ type: 'bind', source: alternate, target: alternate, read_only: true }] },
      },
    });
  },
);

Deno.test('a default worktree without alternates keeps its Compose files unchanged', async () => {
  const { base, project } = await createRepositoryProject('worktree-no-alternates');
  const worktree = join(base, 'standalone');
  await git(project, 'worktree', 'add', '-b', 'standalone', worktree);
  const stack = fakeStack({ binds: { web: [worktree] } });

  const result = await runAce({
    args: ['up', '--json'],
    cwd: worktree,
    runner: withRealGit(stack.runner),
  });

  assertEquals(result.code, 0, result.stdout);
  assertEquals(await Deno.stat(join(worktree, '.ace')).catch(() => null), null);
});

for (const absolute of [true, false]) {
  Deno.test(
    `alternate mounts preserve a symlink path from ${absolute ? 'an absolute' : 'a relative'} entry`,
    async () => {
      const { base, project } = await createRepositoryProject(`alternates-symlink-${absolute}`);
      const objects = join(project, '.git', 'objects');
      const real = join(base, 'real-pool');
      const lexical = join(base, 'external-link');
      await Deno.mkdir(join(real, 'info'), { recursive: true });
      const linked = await new Deno.Command('/bin/ln', { args: ['-s', real, lexical] }).output();
      assertEquals(linked.code, 0);
      await Deno.writeTextFile(
        join(objects, 'info', 'alternates'),
        `${absolute ? lexical : relative(objects, lexical)}\n`,
      );

      // The same identity reached through the link and real path must not recurse forever.
      await Deno.writeTextFile(join(real, 'info', 'alternates'), `${lexical}\n${real}\n`);
      assertEquals(await alternateObjectDirectories(objects), [lexical]);
      const stack = fakeStack({ binds: { web: [project] } });

      const result = await runAce({
        args: ['up', '--json'],
        cwd: project,
        runner: withRealGit(stack.runner),
      });

      assertEquals(result.code, 0, result.stdout);
      assertEquals(await readJson(join(project, '.ace', 'git-mounts.json')), {
        services: {
          web: { volumes: [{ type: 'bind', source: lexical, target: lexical, read_only: true }] },
        },
      });
    },
  );
}
