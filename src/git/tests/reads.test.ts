import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { FetchCheckoutRoot } from '@/git/operations/fetchCheckoutRoot.ts';
import { FetchCommit } from '@/git/operations/fetchCommit.ts';
import { FetchCurrentBranch } from '@/git/operations/fetchCurrentBranch.ts';
import { FetchFileMode } from '@/git/operations/fetchFileMode.ts';
import { FetchFolderExists } from '@/git/operations/fetchFolderExists.ts';
import { FetchStatus } from '@/git/operations/fetchStatus.ts';
import { FetchUnpublishedCount } from '@/git/operations/fetchUnpublishedCount.ts';
import { ListFilesNamed } from '@/git/operations/listFilesNamed.ts';
import { ListUnignoredFiles } from '@/git/operations/listUnignoredFiles.ts';
import { ListWorktrees } from '@/git/operations/listWorktrees.ts';
import { fakeGit, refused } from '@/git/tests/fakes.ts';

const version = ['--version'];

Deno.test(
  'Git.FetchStatus lists the changes, a rename once, without the ignored copies',
  async () => {
    const { git, requests, cwds } = fakeGit({
      stdout: ' M a.txt\0R  new.txt\0old.txt\0?? .env\0?? b.txt\0',
    });

    const entries = await FetchStatus.execute({ git, path: '/checkout', ignore: ['./.env'] });

    assertEquals(entries, [' M a.txt', 'R  new.txt', '?? b.txt']);

    assertEquals(requests, [
      version,
      ['-C', '/checkout', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    ]);

    assertEquals(cwds, ['/checkout', '/checkout']);
  },
);

Deno.test('Git.FetchStatus rejects what Git refuses with git_failed', async () => {
  const { git } = fakeGit(refused);

  const rejection = await assertRejects(
    () => FetchStatus.execute({ git, path: '/checkout' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  assertEquals(rejection.details?.stderr, 'fatal: not a git repository');
});

Deno.test('Git.FetchCommit gives the sha a revision names, or null', async () => {
  const found = fakeGit({ stdout: 'abc123\n' });

  assertEquals(
    await FetchCommit.execute({ git: found.git, path: '/checkout', revision: 'main' }),
    'abc123',
  );

  assertEquals(found.requests, [
    version,
    ['-C', '/checkout', 'rev-parse', '--verify', '--quiet', 'main^{commit}'],
  ]);

  const missing = fakeGit({ exitCode: 1 });

  assertEquals(
    await FetchCommit.execute({ git: missing.git, path: '/checkout', revision: 'ghost' }),
    null,
  );
});

Deno.test('Git.FetchFileMode gives the mode of a file at a commit, or null', async () => {
  const file = fakeGit({ stdout: '100755 blob abc123\tdeploy.sh\n' });
  const input = { path: '/checkout', commit: 'abc123', file: 'deploy.sh' };

  assertEquals(await FetchFileMode.execute({ git: file.git, ...input }), '100755');

  assertEquals(file.requests, [
    version,
    ['-C', '/checkout', 'ls-tree', 'abc123', '--', 'deploy.sh'],
  ]);

  assertEquals(await FetchFileMode.execute({ git: fakeGit({}).git, ...input }), null);

  const folder = fakeGit({ stdout: '040000 tree abc123\tdeploy.sh\n' });

  assertEquals(await FetchFileMode.execute({ git: folder.git, ...input }), null);

  const rejection = await assertRejects(
    () => FetchFileMode.execute({ git: fakeGit(refused).git, ...input }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.FetchFolderExists takes a folder or a link at a commit, not a file', async () => {
  const input = { path: '/checkout', commit: 'abc123', folder: 'sub' };
  const tree = fakeGit({ stdout: '040000 tree def456\tsub\n' });

  assertEquals(await FetchFolderExists.execute({ git: tree.git, ...input }), true);
  assertEquals(tree.requests, [version, ['-C', '/checkout', 'ls-tree', 'abc123', '--', 'sub']]);

  const link = fakeGit({ stdout: '120000 blob def456\tsub\n' });

  assertEquals(await FetchFolderExists.execute({ git: link.git, ...input }), true);

  const file = fakeGit({ stdout: '100644 blob def456\tsub\n' });

  assertEquals(await FetchFolderExists.execute({ git: file.git, ...input }), false);
  assertEquals(await FetchFolderExists.execute({ git: fakeGit({}).git, ...input }), false);

  const rejection = await assertRejects(
    () => FetchFolderExists.execute({ git: fakeGit(refused).git, ...input }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.ListWorktrees gives the folder of every worktree, or git_failed', async () => {
  const { git, requests } = fakeGit({
    stdout:
      'worktree /repo\0HEAD abc123\0branch refs/heads/main\0\0worktree /repo-ws/one\0detached\0',
  });

  assertEquals(await ListWorktrees.execute({ git, repository: '/repo' }), [
    '/repo',
    '/repo-ws/one',
  ]);

  assertEquals(requests, [version, ['-C', '/repo', 'worktree', 'list', '--porcelain', '-z']]);

  const rejection = await assertRejects(
    () => ListWorktrees.execute({ git: fakeGit(refused).git, repository: '/repo' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.FetchCheckoutRoot gives the top of the checkout, or null outside one', async () => {
  const inside = fakeGit({ stdout: '/repo\n' });

  assertEquals(await FetchCheckoutRoot.execute({ git: inside.git, path: '/repo/sub' }), '/repo');

  // Whether there is a repository is asked first; the version only once one is found.
  assertEquals(inside.requests, [['-C', '/repo/sub', 'rev-parse', '--show-toplevel'], version]);

  const outside = fakeGit(refused);

  assertEquals(await FetchCheckoutRoot.execute({ git: outside.git, path: '/tmp' }), null);
  assertEquals(outside.requests, [['-C', '/tmp', 'rev-parse', '--show-toplevel']]);
});

Deno.test('Git.ListUnignoredFiles gives the files Git neither tracks nor ignores', async () => {
  const { git, requests } = fakeGit({ stdout: '.env\0my notes.txt\0' });

  const files = await ListUnignoredFiles.execute({
    git,
    path: '/repo',
    files: ['.env', 'my notes.txt', 'tracked.txt'],
  });

  assertEquals(files, ['.env', 'my notes.txt']);

  assertEquals(requests, [
    version,
    [
      '-C',
      '/repo',
      '--literal-pathspecs',
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
      '--',
      '.env',
      'my notes.txt',
      'tracked.txt',
    ],
  ]);

  const none = fakeGit();

  assertEquals(await ListUnignoredFiles.execute({ git: none.git, path: '/repo', files: [] }), []);
  assertEquals(none.requests, []);

  const rejection = await assertRejects(
    () => ListUnignoredFiles.execute({ git: fakeGit(refused).git, path: '/repo', files: ['.env'] }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.FetchCurrentBranch gives the branch, empty when detached', async () => {
  const { git, requests } = fakeGit({ stdout: 'feature/a\n' });

  assertEquals(await FetchCurrentBranch.execute({ git, path: '/repo' }), 'feature/a');
  assertEquals(requests, [version, ['-C', '/repo', 'branch', '--show-current']]);
  assertEquals(await FetchCurrentBranch.execute({ git: fakeGit({}).git, path: '/repo' }), '');

  const rejection = await assertRejects(
    () => FetchCurrentBranch.execute({ git: fakeGit(refused).git, path: '/repo' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.FetchUnpublishedCount counts the commits no other branch holds', async () => {
  const { git, requests } = fakeGit({ stdout: 'feature/a\n' }, { stdout: '2\n' });

  assertEquals(await FetchUnpublishedCount.execute({ git, path: '/repo' }), 2);

  assertEquals(requests, [
    version,
    ['-C', '/repo', 'branch', '--show-current'],
    [
      '-C',
      '/repo',
      'rev-list',
      '--count',
      'HEAD',
      '--not',
      '--exclude=feature/a',
      '--branches',
      '--remotes',
    ],
  ]);

  const detached = fakeGit({}, { stdout: '0\n' });

  assertEquals(await FetchUnpublishedCount.execute({ git: detached.git, path: '/repo' }), 0);

  assertEquals(detached.requests.at(-1), [
    '-C',
    '/repo',
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    '--branches',
    '--remotes',
  ]);

  const rejection = await assertRejects(
    () => FetchUnpublishedCount.execute({ git: fakeGit(refused).git, path: '/repo' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.ListFilesNamed gives each file of that name once, or null', async () => {
  const { git, requests } = fakeGit({ stdout: 'ace.yaml\0app/ace.yaml\0ace.yaml\0' });

  assertEquals(await ListFilesNamed.execute({ git, path: '/repo', name: 'ace.yaml' }), [
    'ace.yaml',
    'app/ace.yaml',
  ]);

  assertEquals(requests, [
    version,
    [
      '-C',
      '/repo',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ':(glob)**/ace.yaml',
    ],
  ]);

  assertEquals(
    await ListFilesNamed.execute({ git: fakeGit(refused).git, path: '/tmp', name: 'ace.yaml' }),
    null,
  );
});
