import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createGit } from '@/git/git.ts';
import { AddWorktree } from '@/git/operations/addWorktree.ts';
import { FetchStatus } from '@/git/operations/fetchStatus.ts';
import { FetchUnpublishedCount } from '@/git/operations/fetchUnpublishedCount.ts';
import { ListWorktrees } from '@/git/operations/listWorktrees.ts';
import { RemoveWorktree } from '@/git/operations/removeWorktree.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { resultOf } from './helpers/result.ts';
import { testRoot } from './helpers/testRoot.ts';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command('git', {
    args,
    cwd,
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }

  return new TextDecoder().decode(result.stdout);
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

// A repository with one commit on `main`.
async function fixture() {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');

  await Deno.mkdir(primary);
  await Deno.writeTextFile(join(primary, 'README.md'), 'fixture\n');
  await git(primary, 'init', '--quiet', '--initial-branch=main');
  await git(primary, 'config', 'user.email', 'fixture@example.test');
  await git(primary, 'config', 'user.name', 'Fixture');
  await git(primary, 'add', '.');
  await git(primary, 'commit', '--quiet', '-m', 'fixture');

  return { root, primary };
}

function processOutcome(overrides: Partial<ProcessOutcome>): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

function injectingRunner(inject: (request: ProcessRequest) => ProcessOutcome | null) {
  const real = createProcessRunner();
  const calls: string[][] = [];

  const runner: ProcessRunner = {
    run(request) {
      calls.push(request.argv);
      const injected = inject(request);

      return injected ? Promise.resolve(injected) : real.run(request);
    },
  };

  return { runner, calls };
}

Deno.test('a cancelled remote-HEAD lookup stops with operation_cancelled', async () => {
  const { root, primary } = await fixture();

  try {
    const { runner, calls } = injectingRunner(({ argv }) =>
      argv.includes('symbolic-ref') ? processOutcome({ exitCode: null, cancelled: true }) : null,
    );

    const result = await resultOf(async () =>
      AddWorktree.execute({
        git: createGit({ runner, signal: new AbortController().signal }),
        primaryPath: await Deno.realPath(primary),
        workspacePath: join(root, 'feature'),
        branch: 'feature',
        baseRef: '',
      }),
    );

    assertEquals(result, { success: false, errors: [{ id: 'operation_cancelled' }] });
    assertEquals(
      calls.filter((argv) => argv.includes('worktree')),
      [],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('ref probe failures other than absence stop with their own identifier', async () => {
  const { root, primary } = await fixture();

  try {
    const primaryPath = await Deno.realPath(primary);

    const worktree = (inject: (request: ProcessRequest) => ProcessOutcome | null) => {
      const { runner, calls } = injectingRunner(inject);

      return resultOf(() =>
        AddWorktree.execute({
          git: createGit({ runner, signal: new AbortController().signal }),
          primaryPath,
          workspacePath: join(root, 'feature'),
          branch: 'feature',
          baseRef: 'main',
        }),
      ).then((result) => ({ result, added: calls.filter((argv) => argv.includes('worktree')) }));
    };

    assertEquals(
      await worktree(({ argv }) =>
        argv.includes('refs/remotes/origin/feature')
          ? processOutcome({ exitCode: null, timedOut: true })
          : null,
      ),
      { result: { success: false, errors: [{ id: 'operation_timeout' }] }, added: [] },
    );

    assertEquals(
      await worktree(({ argv }) =>
        argv.includes('refs/heads/feature') ? processOutcome({ exitCode: 128 }) : null,
      ),
      {
        result: {
          success: false,
          errors: [{ id: 'git_failed' }],
          details: { stderr: '', exitCode: 128, truncated: false, tool: 'git' },
        },
        added: [],
      },
    );

    assertEquals(
      await worktree(({ argv }) =>
        argv.includes('refs/heads/feature')
          ? processOutcome({ exitCode: null, cancelled: true })
          : null,
      ),
      { result: { success: false, errors: [{ id: 'operation_cancelled' }] }, added: [] },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a genuinely absent remote HEAD without a base ref is base_ref_unresolved', async () => {
  const { root, primary } = await fixture();

  try {
    const result = await resultOf(async () =>
      AddWorktree.execute({
        git: createGit({ runner: createProcessRunner(), signal: new AbortController().signal }),
        primaryPath: await Deno.realPath(primary),
        workspacePath: join(root, 'feature'),
        branch: 'feature',
        baseRef: '',
      }),
    );

    assertEquals(result, { success: false, errors: [{ id: 'base_ref_unresolved' }] });
    await assertRejects(() => Deno.stat(join(root, 'feature')), Deno.errors.NotFound);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'Git.RemoveWorktree removes a clean worktree and refuses a dirty one without force',
  async () => {
    const { root, primary } = await fixture();
    const clean = join(root, 'clean');
    const dirty = join(root, 'dirty');

    try {
      await git(primary, 'worktree', 'add', '--quiet', '-b', 'clean', clean);
      await git(primary, 'worktree', 'add', '--quiet', '-b', 'dirty', dirty);
      await Deno.writeTextFile(join(dirty, 'scratch.txt'), 'untracked\n');

      const Git = createGit({
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      });

      assertEquals(
        await resultOf(() =>
          RemoveWorktree.execute({ git: Git, repository: primary, path: clean }),
        ),
        {
          success: true,
          data: undefined,
          errors: [],
        },
      );

      assertEquals(await exists(clean), false);

      const refused = await resultOf(() =>
        RemoveWorktree.execute({ git: Git, repository: primary, path: dirty }),
      );

      assertEquals(refused.errors, [{ id: 'git_failed' }]);
      assertEquals(!refused.success && refused.details?.tool, 'git');
      assertEquals(!refused.success && refused.details?.exitCode, 128);
      assertEquals(
        !refused.success &&
          refused.details?.stderr.includes('contains modified or untracked files'),
        true,
      );

      assertEquals(await Deno.readTextFile(join(dirty, 'scratch.txt')), 'untracked\n');

      assertEquals(
        await resultOf(() =>
          RemoveWorktree.execute({ git: Git, repository: primary, path: 'relative/path' }),
        ),
        {
          success: false,
          errors: [{ id: 'repository_path_invalid' }],
        },
      );

      assertEquals(
        await resultOf(() =>
          RemoveWorktree.execute({ git: Git, repository: primary, path: dirty, force: true }),
        ),
        {
          success: true,
          data: undefined,
          errors: [],
        },
      );

      assertEquals(await exists(dirty), false);

      const listed = await git(primary, 'worktree', 'list', '--porcelain');
      assertEquals(listed.includes(clean) || listed.includes(dirty), false);
      // Branches are preserved; only the checkouts go.
      assert((await git(primary, 'branch', '--list', 'clean', 'dirty')).includes('dirty'));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('worktrees lists the checkout and every registered worktree', async () => {
  const { root, primary } = await fixture();

  try {
    const Git = createGit({ runner: createProcessRunner(), signal: new AbortController().signal });
    const worktree = join(root, 'feature');

    await git(primary, 'worktree', 'add', '--quiet', '-b', 'feature', worktree);

    const listed = await resultOf(() => ListWorktrees.execute({ git: Git, repository: primary }));

    assertEquals(listed.success && listed.data.sort(), [primary, worktree].sort());
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'status and unpublishedCommits see uncommitted work and commits no branch holds',
  async () => {
    const { root, primary } = await fixture();

    try {
      const Git = createGit({
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      });

      const worktree = join(root, 'feature');

      await git(primary, 'worktree', 'add', '--quiet', '-b', 'feature', worktree);

      assertEquals(await resultOf(() => FetchStatus.execute({ git: Git, path: worktree })), {
        success: true,
        data: [],
        errors: [],
      });

      assertEquals(
        await resultOf(() => FetchUnpublishedCount.execute({ git: Git, path: worktree })),
        {
          success: true,
          data: 0,
          errors: [],
        },
      );

      await Deno.writeTextFile(join(worktree, 'notes.txt'), 'x');
      assertEquals(await resultOf(() => FetchStatus.execute({ git: Git, path: worktree })), {
        success: true,
        data: ['?? notes.txt'],
        errors: [],
      });

      await git(worktree, 'add', 'notes.txt');
      await git(
        worktree,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '--quiet',
        '-m',
        'work',
      );

      assertEquals(
        await resultOf(() => FetchUnpublishedCount.execute({ git: Git, path: worktree })),
        {
          success: true,
          data: 1,
          errors: [],
        },
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('an existing local branch gets a worktree without a configured base', async () => {
  const { root, primary } = await fixture();

  try {
    const Git = createGit({ runner: createProcessRunner(), signal: new AbortController().signal });
    const workspacePath = join(root, 'existing');

    await git(primary, 'branch', 'existing');

    const created = await resultOf(async () =>
      AddWorktree.execute({
        git: Git,
        primaryPath: await Deno.realPath(primary),
        workspacePath,
        branch: 'existing',
        baseRef: '',
      }),
    );

    assertEquals(created.success, true);
    assertEquals((await git(workspacePath, 'branch', '--show-current')).trim(), 'existing');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'status keeps the leading space of the first entry and every kind of change',
  async () => {
    const { root, primary } = await fixture();

    try {
      const Git = createGit({
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      });

      const worktree = join(root, 'feature');

      await git(primary, 'worktree', 'add', '--quiet', '-b', 'feature', worktree);
      await Deno.writeTextFile(join(worktree, 'a.txt'), 'a\n');
      await Deno.writeTextFile(join(worktree, 'b.txt'), 'b\n');
      await Deno.writeTextFile(join(worktree, 'c.txt'), 'c\n');
      await git(worktree, 'add', '.');
      await git(
        worktree,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-q',
        '-m',
        'files',
      );

      await Deno.writeTextFile(join(worktree, 'a.txt'), 'changed\n');
      await Deno.remove(join(worktree, 'b.txt'));
      await git(worktree, 'mv', 'c.txt', 'moved c.txt');
      await Deno.writeTextFile(join(worktree, 'my notes.txt'), 'x');
      await Deno.writeTextFile(join(worktree, '.env'), 'x');

      assertEquals(await resultOf(() => FetchStatus.execute({ git: Git, path: worktree })), {
        success: true,
        data: [' M a.txt', ' D b.txt', 'R  moved c.txt', '?? .env', '?? my notes.txt'],
        errors: [],
      });

      // Only an untracked file named exactly in `ignore` is left out.
      assertEquals(
        await resultOf(() =>
          FetchStatus.execute({
            git: Git,
            path: worktree,
            ignore: ['.env', 'a.txt', './my notes.txt'],
          }),
        ),
        {
          success: true,
          data: [' M a.txt', ' D b.txt', 'R  moved c.txt'],
          errors: [],
        },
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('worktrees reads a path with spaces whole', async () => {
  const { root, primary } = await fixture();

  try {
    const Git = createGit({ runner: createProcessRunner(), signal: new AbortController().signal });
    const worktree = join(root, 'my feature');

    await git(primary, 'worktree', 'add', '--quiet', '-b', 'feature', worktree);

    const listed = await resultOf(() => ListWorktrees.execute({ git: Git, repository: primary }));

    assertEquals(listed.success && listed.data.sort(), [primary, worktree].sort());
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
