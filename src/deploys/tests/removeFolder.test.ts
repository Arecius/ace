import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { RemoveFolder } from '@/deploys/operations/removeFolder.ts';
import { fakeGit, fakeRunner, testRoot } from '@/deploys/tests/fakes.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

type Answers = Parameters<typeof fakeGit>[1];

// A folder made for one deploy, as the deploy makes it, with a file the script left in it.
async function leftover() {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(
    await Deno.makeTempDir({ dir: testRoot, prefix: 'removing-' }),
  );

  await Deno.writeTextFile(join(folder, 'left.txt'), 'left');

  return folder;
}

async function gone(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return false;
  } catch {
    return true;
  }
}

function removing(folder: string, answers: Answers = {}) {
  const { git, calls, requests } = fakeGit('/repository', answers);
  const { runner } = fakeRunner();
  const { trace, events } = tracing();

  const remove = () =>
    runWithTrace(trace, () =>
      RemoveFolder.execute({
        cleanupGit: git,
        runner,
        context: contextOf(),
        repository: '/repository',
        folder,
        worktree: join(folder, 'invocation-1'),
      }),
    );

  return { remove, calls, requests, events };
}

Deno.test(
  'Deploys.RemoveFolder removes the folder and its worktree, and says nothing is left',
  async () => {
    const folder = await leftover();
    const { remove, calls, requests, events } = removing(folder);

    assertEquals(await remove(), { remaining: [], helperComplete: true });
    assertEquals(await gone(folder), true);
    assertEquals(calls, ['removeWorktree', 'removeWorktree', 'worktrees']);

    // Removed by the one path that is this deploy's own, forced, even when a script locked it.
    assertEquals(requests[0], [
      '-C',
      '/repository',
      'worktree',
      'remove',
      '--force',
      '--force',
      join(folder, 'invocation-1'),
    ]);

    assertEquals(events, [
      'Deploys.RemoveFolder started',
      'Git.RemoveWorktree started',
      'Git.RemoveWorktree completed',
      'Stacks.RemoveDisposableFolder started',
      'Stacks.RemoveDisposableFolder completed',
      'Git.RemoveWorktree started',
      'Git.RemoveWorktree completed',
      'Git.ListWorktrees started',
      'Git.ListWorktrees completed',
      'Deploys.RemoveFolder completed',
    ]);
  },
);

Deno.test('Deploys.RemoveFolder goes on when Git refuses to remove the worktree', async () => {
  const folder = await leftover();

  const { remove } = removing(folder, {
    git: [{ argv: ['worktree', 'remove'], outcome: { exitCode: 128, stderr: 'fatal: refused' } }],
  });

  assertEquals(await remove(), { remaining: [], helperComplete: true });
  assertEquals(await gone(folder), true);
});

Deno.test(
  'Deploys.RemoveFolder rejects when Git still lists the worktree, or cannot say',
  async () => {
    const folder = await leftover();

    const listed = removing(folder, {
      git: [
        {
          argv: ['worktree', 'list'],
          outcome: { stdout: `worktree ${join(folder, 'invocation-1')}\0` },
        },
      ],
    });

    const rejection = await assertRejects(() => listed.remove(), Rejection);

    assertEquals(rejection.errors, [{ id: 'cleanup_incomplete' }]);

    assertEquals(rejection.fields, {
      cleanupRemaining: [],
      cleanupHelperComplete: true,
      cleanupComplete: false,
      worktree: folder,
    });

    assertEquals(Object.keys(rejection.fields), [
      'cleanupRemaining',
      'cleanupHelperComplete',
      'cleanupComplete',
      'worktree',
    ]);

    assertEquals(listed.events, [
      'Deploys.RemoveFolder started',
      'Git.RemoveWorktree started',
      'Git.RemoveWorktree completed',
      'Stacks.RemoveDisposableFolder started',
      'Stacks.RemoveDisposableFolder completed',
      'Git.RemoveWorktree started',
      'Git.RemoveWorktree completed',
      'Git.ListWorktrees started',
      'Git.ListWorktrees completed',
      'Deploys.RemoveFolder rejected',
    ]);

    const mute = removing(await leftover(), {
      git: [
        { argv: ['worktree', 'list'], outcome: { exitCode: 128, stderr: 'fatal: bad object' } },
      ],
    });

    assertEquals((await assertRejects(() => mute.remove(), Rejection)).errors, [
      { id: 'cleanup_incomplete' },
    ]);
  },
);

Deno.test('Deploys.RemoveFolder passes a defect on', async () => {
  const folder = await leftover();

  const broken = removing(folder, {
    git: [
      {
        argv: ['worktree', 'remove'],
        outcome: () => {
          throw new TypeError('a defect');
        },
      },
    ],
  });

  assertEquals((await assertRejects(() => broken.remove(), TypeError)).message, 'a defect');
  assertEquals(broken.events, [
    'Deploys.RemoveFolder started',
    'Git.RemoveWorktree started',
    'Git.RemoveWorktree failed',
    'Deploys.RemoveFolder failed',
  ]);

  await Deno.remove(folder, { recursive: true });
});
