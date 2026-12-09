import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { slowGitTimeoutMs, tagTimeoutMs } from '@/git/lib/client.ts';
import { CreateTag } from '@/git/operations/createTag.ts';
import { FetchOrigin } from '@/git/operations/fetchOrigin.ts';
import { FetchOriginUrl } from '@/git/operations/fetchOriginUrl.ts';
import { ListLocalTags } from '@/git/operations/listLocalTags.ts';
import { ListOriginTags } from '@/git/operations/listOriginTags.ts';
import { PushTag } from '@/git/operations/pushTag.ts';
import { fakeGit, refused } from '@/git/tests/fakes.ts';

const version = ['--version'];

Deno.test('Git.FetchOrigin fetches origin with --prune and rejects what Git refuses', async () => {
  const { git, requests, cwds, calls } = fakeGit({});

  await FetchOrigin.execute({ git, path: '/repo' });

  assertEquals(requests, [version, ['-C', '/repo', 'fetch', '--prune', 'origin']]);
  assertEquals(cwds, ['/repo', '/repo']);
  assertEquals(calls[1].timeoutMs, slowGitTimeoutMs);
  assertEquals(calls[1].group, false);

  const rejection = await assertRejects(
    () => FetchOrigin.execute({ git: fakeGit(refused).git, path: '/repo' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  assertEquals(rejection.details?.stderr, 'fatal: not a git repository');

  const cancelled = await assertRejects(
    () => FetchOrigin.execute({ git: fakeGit({ cancelled: true }).git, path: '/repo' }),
    Rejection,
  );

  assertEquals(cancelled.errors, [{ id: 'operation_cancelled' }]);
});

Deno.test(
  'Git.ListOriginTags reads all tags or a pattern, peeling annotated tags and honouring noPrompts',
  async () => {
    const all = fakeGit({
      stdout: [
        'aaa111\trefs/tags/v1.0',
        'bbb222\trefs/tags/v2.0',
        'ccc333\trefs/tags/v2.0^{}',
      ].join('\n'),
    });

    assertEquals(
      await ListOriginTags.execute({ git: all.git, path: '/repo' }),
      new Map([
        ['v1.0', 'aaa111'],
        ['v2.0', 'ccc333'],
      ]),
    );

    assertEquals(all.requests, [version, ['-C', '/repo', 'ls-remote', '--tags', 'origin']]);
    assertEquals(all.calls[1].timeoutMs, slowGitTimeoutMs);
    assertEquals(all.calls[1].group, false);

    const filtered = fakeGit({
      stdout: 'ddd444\trefs/tags/release/1\n',
    });

    assertEquals(
      await ListOriginTags.execute({
        git: filtered.git,
        path: '/repo',
        pattern: 'release/*',
        timeoutMs: tagTimeoutMs,
        noPrompts: true,
      }),
      new Map([['release/1', 'ddd444']]),
    );

    assertEquals(filtered.requests, [
      version,
      ['-C', '/repo', 'ls-remote', '--tags', 'origin', 'refs/tags/release/*'],
    ]);

    assertEquals(filtered.calls[1].timeoutMs, tagTimeoutMs);
    assertEquals(filtered.calls[1].group, true);
    assertEquals(filtered.calls[1].env.GIT_TERMINAL_PROMPT, '0');

    const rejection = await assertRejects(
      () => ListOriginTags.execute({ git: fakeGit(refused).git, path: '/repo' }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  },
);

Deno.test('Git.FetchOriginUrl returns the configured origin URL or git_failed', async () => {
  const { git, requests } = fakeGit({ stdout: 'git@example.com:shop.git\n' });

  assertEquals(await FetchOriginUrl.execute({ git, path: '/repo' }), 'git@example.com:shop.git');
  assertEquals(requests, [version, ['-C', '/repo', 'remote', 'get-url', 'origin']]);

  const rejection = await assertRejects(
    () => FetchOriginUrl.execute({ git: fakeGit(refused).git, path: '/repo' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test(
  'Git.CreateTag creates a local tag at the commit, or rejects with git_failed',
  async () => {
    const { git, requests } = fakeGit({});

    await CreateTag.execute({ git, path: '/repo', tag: 'v1.0', commit: 'abc123' });
    assertEquals(requests, [version, ['-C', '/repo', 'tag', 'v1.0', 'abc123']]);

    const rejection = await assertRejects(
      () =>
        CreateTag.execute({
          git: fakeGit({ exitCode: 128, stderr: 'fatal: tag already exists' }).git,
          path: '/repo',
          tag: 'v1.0',
          commit: 'abc123',
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
    assertEquals(rejection.details?.stderr, 'fatal: tag already exists');
  },
);

Deno.test(
  'Git.ListLocalTags lists local tags under a prefix, peeling annotated tags to their commit',
  async () => {
    const { git, requests } = fakeGit({
      stdout: ['release/1 aaa111 ', 'release/2 bbb222 ccc333'].join('\n'),
    });

    assertEquals(
      await ListLocalTags.execute({ git, path: '/repo', prefix: 'release/' }),
      new Map([
        ['release/1', 'aaa111'],
        ['release/2', 'ccc333'],
      ]),
    );

    assertEquals(requests, [
      version,
      [
        '-C',
        '/repo',
        'for-each-ref',
        '--format=%(refname:strip=2) %(objectname) %(*objectname)',
        'refs/tags/release/',
      ],
    ]);

    const all = fakeGit({});

    assertEquals(await ListLocalTags.execute({ git: all.git, path: '/repo' }), new Map());

    assertEquals(all.requests[1], [
      '-C',
      '/repo',
      'for-each-ref',
      '--format=%(refname:strip=2) %(objectname) %(*objectname)',
      'refs/tags/',
    ]);

    const rejection = await assertRejects(
      () => ListLocalTags.execute({ git: fakeGit(refused).git, path: '/repo' }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  },
);

Deno.test(
  'Git.PushTag pushes one tag with no prompts, and rejects refusals or up-to-date',
  async () => {
    const ok = fakeGit({
      stdout: 'hook line\nTo git@example.com:shop.git\n*\tabc123:refs/tags/v1.0\t[new tag]\nDone\n',
    });

    await PushTag.execute({ git: ok.git, path: '/repo', commit: 'abc123', tag: 'v1.0' });

    assertEquals(ok.requests, [
      version,
      [
        '-C',
        '/repo',
        'push',
        '--porcelain',
        '--no-follow-tags',
        '--recurse-submodules=no',
        'origin',
        'abc123:refs/tags/v1.0',
      ],
    ]);

    assertEquals(ok.calls[1].timeoutMs, tagTimeoutMs);
    assertEquals(ok.calls[1].group, true);
    assertEquals(ok.calls[1].env.GIT_TERMINAL_PROMPT, '0');

    // A pre-push hook printing a fake `=` line before `To ` is ignored.
    const hookNoise = fakeGit({
      stdout:
        '=\tabc123:refs/tags/v1.0\t[up to date]\nTo origin\n*\tabc123:refs/tags/v1.0\t[new tag]\n',
    });

    await PushTag.execute({
      git: hookNoise.git,
      path: '/repo',
      commit: 'abc123',
      tag: 'v1.0',
      timeoutMs: 45000,
    });

    assertEquals(hookNoise.calls[1].timeoutMs, 45000);

    const rejected = await assertRejects(
      () =>
        PushTag.execute({
          git: fakeGit({
            exitCode: 1,
            stdout: 'To origin\n!\tabc123:refs/tags/v1.0\t[rejected] (already exists)\nDone\n',
            stderr: 'error: failed to push',
          }).git,
          path: '/repo',
          commit: 'abc123',
          tag: 'v1.0',
        }),
      Rejection,
    );

    assertEquals(rejected.errors, [{ id: 'git_failed' }]);
    assertEquals(
      rejected.details?.stderr,
      '!\tabc123:refs/tags/v1.0\t[rejected] (already exists)\nerror: failed to push',
    );

    const upToDate = await assertRejects(
      () =>
        PushTag.execute({
          git: fakeGit({
            exitCode: 0,
            stdout: 'To origin\n=\tabc123:refs/tags/v1.0\t[up to date]\nDone\n',
          }).git,
          path: '/repo',
          commit: 'abc123',
          tag: 'v1.0',
        }),
      Rejection,
    );

    assertEquals(upToDate.errors, [{ id: 'git_failed' }]);
    assertEquals(upToDate.details, {
      stderr: 'origin already has v1.0 at this commit, so nothing was pushed.',
      exitCode: 0,
      truncated: false,
      tool: 'git',
    });

    const timedOut = await assertRejects(
      () =>
        PushTag.execute({
          git: fakeGit({ timedOut: true, exitCode: null }).git,
          path: '/repo',
          commit: 'abc123',
          tag: 'v1.0',
        }),
      Rejection,
    );

    assertEquals(timedOut.errors, [{ id: 'operation_timeout' }]);
  },
);
