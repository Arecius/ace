import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { composeTail, fakeStack } from './helpers/fake-docker.ts';
import {
  createNestedRepositoryProject,
  createRepositoryProject,
  runAce,
  withRealGit,
} from './helpers/derived-project.ts';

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
