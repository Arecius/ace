import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { renderEnvelope } from '@/cli/output.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import {
  createMultiRepositoryProject,
  createRepositoryProject,
  git,
  runAce,
  symlink,
} from './helpers/derivedProject.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';

// A non-writable containing directory reproduces the host unlink refusal without requiring
// privileged tests. The fake helper acts as root by restoring permission before deleting it.
for (const mode of ['success', 'failure', 'timeout', 'clean', 'file'] as const) {
  Deno.test(`deploy root leftovers: ${mode}`, async () => {
    const { base, project } = await createRepositoryProject(`root-cleanup-${mode}`);
    const temporary = join(base, 'tmp');
    await Deno.mkdir(temporary);
    await Deno.writeTextFile(
      join(project, 'ace.yaml'),
      `${await Deno.readTextFile(join(project, 'ace.yaml'))}\ndeploy:\n  test: { argv: [sh, script.sh], tags: off }\n`,
    );

    await Deno.writeTextFile(join(project, 'script.sh'), 'true\n');
    await git(project, 'add', '.');
    await git(project, 'commit', '-qm', 'deploy');
    await git(base, 'init', '-q', '--bare', join(base, 'origin.git'));
    await git(project, 'remote', 'add', 'origin', join(base, 'origin.git'));
    await git(project, 'push', '-q', 'origin', 'main');
    const outside = join(base, 'outside');
    await Deno.writeTextFile(outside, 'sentinel');
    const real = createProcessRunner();
    const requests: ProcessRequest[] = [];
    let locked = '';

    const runner: ProcessRunner = {
      async run(request) {
        requests.push(request);

        if (request.executable === 'git') {
          return real.run(request);
        }

        if (request.executable === '/bin/sh' && request.output === 'stream') {
          if (mode === 'file') {
            const file = join(request.cwd, 'readonly-file');
            await Deno.writeTextFile(file, 'removable');
            await Deno.chmod(file, 0o444);
          } else if (mode !== 'clean') {
            locked = join(request.cwd, 'root-written');
            await Deno.mkdir(locked);
            await Deno.writeTextFile(join(locked, 'file'), 'leftover');
            await symlink(outside, join(locked, 'outside'));
            await Deno.chmod(locked, 0o555);
          }

          return outcome();
        }

        if (request.executable === '/bin/sh') {
          return outcome({ exitCode: 1 });
        }

        if (request.executable === 'docker') {
          if (request.argv[0] === 'run') {
            if (mode === 'failure') {
              return outcome({ exitCode: 1 });
            }

            if (mode === 'timeout') {
              return outcome({ exitCode: null, timedOut: true });
            }

            await Deno.chmod(locked, 0o755);
            const mount = request.argv[request.argv.indexOf('--mount') + 1];
            const folder = mount.match(/src=([^,]+)/)?.[1];
            assert(folder);
            await Deno.remove(folder, { recursive: true });
          }

          return outcome();
        }

        throw new Error(`Unexpected ${request.executable}`);
      },
    };

    const previous = Deno.env.get('TMPDIR');
    Deno.env.set('TMPDIR', temporary);

    try {
      const result = await runAce({
        args: ['deploy', 'test', 'main', '--json'],
        cwd: project,
        runner,
      });

      for (const request of requests.filter((r) => r.executable === 'docker')) {
        assertEquals(request.parentBound, true, request.argv.join(' '));
        assertEquals(request.group, true, request.argv.join(' '));
      }

      const helpers = requests.filter((r) => r.executable === 'docker' && r.argv[0] === 'run');
      assertEquals(helpers.length, mode === 'clean' || mode === 'file' ? 0 : 1, result.stdout);

      if (mode === 'success' || mode === 'clean' || mode === 'file') {
        assertEquals(result.code, 0, result.stdout);
        assertEquals(await Array.fromAsync(Deno.readDir(temporary)), []);
        assertEquals(
          (await git(project, 'worktree', 'list', '--porcelain')).split('worktree ').length,
          2,
        );

        assertEquals(await git(project, 'worktree', 'prune', '--dry-run', '--verbose'), '');
      } else {
        assertEquals(result.code, 6, result.stdout);
        assertStringIncludes(result.stdout, 'cleanup_incomplete');
        assertStringIncludes(
          renderEnvelope(JSON.parse(result.stdout), false),
          join(locked, 'file'),
        );

        assertStringIncludes(result.stdout, locked);
      }

      assertEquals(await Deno.readTextFile(outside), 'sentinel');

      if (helpers.length) {
        const [helper] = helpers;
        assert(helper.timeoutMs !== null && helper.timeoutMs <= 30000);
        assertEquals(helper.argv.filter((a) => a === '--mount').length, 1);
        assertStringIncludes(helper.argv.join(' '), 'bind-recursive=disabled');
        assertStringIncludes(helper.argv.join(' '), '--network none');
        assertStringIncludes(helper.argv.join(' '), 'dev.ace.root-cleanup=true');
        assert(!helper.argv.includes('--privileged'));
        assert(requests.some((r) => r.executable === 'docker' && r.argv[0] === 'rm'));
      }
    } finally {
      if (previous === undefined) {
        Deno.env.delete('TMPDIR');
      } else {
        Deno.env.set('TMPDIR', previous);
      }

      if (locked) {
        await Deno.chmod(locked, 0o755).catch(() => {});
      }

      await Deno.remove(base, { recursive: true });
    }
  });
}

Deno.test('workspace root leftovers are removed and their registration is cleaned', async () => {
  const { base, project } = await createRepositoryProject('root-workspace');
  const real = createProcessRunner();
  const stack = fakeStack();
  const requests: ProcessRequest[] = [];
  const workspace = join(base, 'shop-workspaces', 'feature');
  const locked = join(workspace, 'root-written');

  const runner: ProcessRunner = {
    async run(request) {
      requests.push(request);

      if (request.executable === 'git') {
        return real.run(request);
      }

      if (request.executable === 'docker' && request.argv[0] === 'run') {
        await Deno.chmod(locked, 0o755);
        await Deno.remove(workspace, { recursive: true });

        return outcome();
      }

      return stack.runner.run(request);
    },
  };

  try {
    assertEquals(
      (await runAce({ args: ['workspace', 'create', 'feature', '--json'], cwd: project, runner }))
        .code,
      0,
    );

    await Deno.mkdir(locked);
    await Deno.writeTextFile(join(locked, 'file'), 'leftover');
    await Deno.chmod(locked, 0o555);

    const result = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--discard-source', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(result.code, 0, result.stdout);
    assertEquals(await Deno.stat(workspace).catch(() => null), null);
    assertEquals(await git(project, 'worktree', 'prune', '--dry-run', '--verbose'), '');
    assertEquals(
      (await git(project, 'worktree', 'list', '--porcelain')).split('worktree ').length,
      2,
    );

    assertEquals(
      requests.filter((r) => r.executable === 'docker' && r.argv[0] === 'run').length,
      1,
    );
  } finally {
    await Deno.chmod(locked, 0o755).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('workspace helper failure lists the exact remaining paths', async () => {
  const { base, project } = await createRepositoryProject('root-workspace-failure');
  const real = createProcessRunner();
  const stack = fakeStack();
  const workspace = join(base, 'shop-workspaces', 'feature');
  const locked = join(workspace, 'root-written');
  let runs = 0;

  const runner: ProcessRunner = {
    run(request) {
      if (request.executable === 'git') {
        return real.run(request);
      }

      if (request.executable === 'docker' && request.argv[0] === 'run') {
        runs += 1;

        return Promise.resolve(outcome({ exitCode: 1 }));
      }

      return stack.runner.run(request);
    },
  };

  try {
    assertEquals(
      (await runAce({ args: ['workspace', 'create', 'feature', '--json'], cwd: project, runner }))
        .code,
      0,
    );

    await Deno.mkdir(locked);
    await Deno.writeTextFile(join(locked, 'file'), 'leftover');
    await Deno.chmod(locked, 0o555);

    const result = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--discard-source', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(result.code, 3, result.stdout);
    assertStringIncludes(result.stdout, 'permission_denied');
    assertStringIncludes(result.stdout, join(locked, 'file'));
    assertEquals(runs, 1);
  } finally {
    await Deno.chmod(locked, 0o755).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('cleanup rejects a symlink root and a symlink ancestor before deletion', async () => {
  const { RemoveDisposableFolder } = await import('@/stacks/operations/removeDisposableFolder.ts');
  const { base } = await createRepositoryProject('root-cleanup-alias');
  const outside = join(base, 'outside');
  await Deno.mkdir(outside);
  await Deno.mkdir(join(outside, 'child'));
  await Deno.writeTextFile(join(outside, 'child', 'sentinel'), 'keep');
  await symlink(outside, join(base, 'alias'));

  const runner: ProcessRunner = {
    run() {
      throw new Error('No Docker for invalid paths');
    },
  };

  try {
    for (const folder of [join(base, 'alias'), join(base, 'alias', 'child'), '/', 'relative']) {
      assertEquals(
        (await RemoveDisposableFolder.execute({ folder, project: 'test', runner })).remaining,
        [folder],
      );
    }

    assertEquals(await Deno.readTextFile(join(outside, 'child', 'sentinel')), 'keep');
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('a running writer prevents the helper from starting', async () => {
  const { RemoveDisposableFolder } = await import('@/stacks/operations/removeDisposableFolder.ts');
  const { base } = await createRepositoryProject('root-cleanup-writer');
  const folder = join(base, 'disposable');
  await Deno.mkdir(folder);
  await Deno.writeTextFile(join(folder, 'file'), 'keep');
  await Deno.chmod(folder, 0o555);
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      if (request.argv[0] === 'ps') {
        return Promise.resolve(outcome({ stdout: 'writer\n' }));
      }

      if (request.argv.includes('inspect')) {
        return Promise.resolve(
          outcome({ stdout: JSON.stringify([{ Type: 'bind', Source: base, RW: true }]) }),
        );
      }

      if (request.argv[0] === 'rm') {
        return Promise.resolve(outcome({ exitCode: 1, stderr: 'No such container' }));
      }

      throw new Error('Writer must not overlap helper');
    },
  };

  try {
    assertEquals(
      (await RemoveDisposableFolder.execute({ folder, project: 'test', runner })).remaining,
      [folder, join(folder, 'file')],
    );

    assertEquals(requests.filter((r) => r.argv[0] === 'run').length, 0);
    assertEquals(await Deno.readTextFile(join(folder, 'file')), 'keep');
  } finally {
    await Deno.chmod(folder, 0o755);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('one helper cleans a workspace with multiple blocked worktrees', async () => {
  const { base, project } = await createMultiRepositoryProject('root-workspace-multiple');
  const workspace = join(base, 'multi-fixture-workspaces', 'feature');
  const real = createProcessRunner();
  const stack = fakeStack();
  let runs = 0;

  const runner: ProcessRunner = {
    async run(request) {
      if (request.executable === 'git') {
        return real.run(request);
      }

      if (request.executable === 'docker' && request.argv[0] === 'run') {
        runs += 1;
        const mount = request.argv[request.argv.indexOf('--mount') + 1];
        const folder = mount.match(/src=([^,]+)/)?.[1];
        assert(folder);

        for (const repository of ['backend', 'frontend']) {
          const locked = join(workspace, repository, 'root-written');

          if (locked.startsWith(`${folder}/`)) {
            await Deno.chmod(locked, 0o755).catch(() => {});
          }
        }

        await Deno.remove(folder, { recursive: true });

        return outcome();
      }

      return stack.runner.run(request);
    },
  };

  try {
    const created = await runAce({
      args: ['workspace', 'create', 'feature', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(created.code, 0, created.stdout);

    for (const repository of ['backend', 'frontend']) {
      const locked = join(workspace, repository, 'root-written');
      await Deno.mkdir(locked);
      await Deno.writeTextFile(join(locked, 'file'), 'leftover');
      await Deno.chmod(locked, 0o555);
    }

    const removed = await runAce({
      args: ['workspace', 'remove', 'feature', '--yes', '--discard-source', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(removed.code, 0, removed.stdout);
    assertEquals(runs, 1);

    for (const repository of ['backend', 'frontend', 'definition']) {
      assertEquals(
        await git(join(base, repository), 'worktree', 'prune', '--dry-run', '--verbose'),
        '',
      );
    }
  } finally {
    for (const repository of ['backend', 'frontend']) {
      await Deno.chmod(join(workspace, repository, 'root-written'), 0o755).catch(() => {});
    }

    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('a timed-out helper remains incomplete even if it emptied the folder', async () => {
  const { RemoveDisposableFolder } = await import('@/stacks/operations/removeDisposableFolder.ts');
  const { base } = await createRepositoryProject('root-cleanup-timeout-empty');
  const folder = join(base, 'disposable');
  await Deno.mkdir(folder);
  await Deno.writeTextFile(join(folder, 'file'), 'leftover');
  await Deno.chmod(folder, 0o555);

  const runner: ProcessRunner = {
    async run(request) {
      if (request.argv[0] === 'run') {
        await Deno.chmod(folder, 0o755);
        await Deno.remove(folder, { recursive: true });

        return outcome({ exitCode: null, timedOut: true });
      }

      return outcome();
    },
  };

  try {
    assertEquals(await RemoveDisposableFolder.execute({ folder, project: 'test', runner }), {
      complete: false,
      remaining: [],
    });
  } finally {
    await Deno.chmod(folder, 0o755).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('existing dead-owner recovery removes a labelled cleanup helper', async () => {
  const { RemoveDisposableFolder } = await import('@/stacks/operations/removeDisposableFolder.ts');
  const { createDocker } = await import('@/docker/docker.ts');
  const { Recover } = await import('@/runs/operations/recover.ts');
  const { base } = await createRepositoryProject('root-cleanup-recovery');
  const folder = join(base, 'disposable');
  const project = 'root-helper-recovery';
  await Deno.mkdir(folder);
  await Deno.writeTextFile(join(folder, 'file'), 'leftover');
  await Deno.chmod(folder, 0o555);
  const labels: Record<string, string> = {};
  let recovering = false;
  let recovered = 0;

  const runner: ProcessRunner = {
    async run(request) {
      if (request.argv[0] === 'run') {
        request.argv.forEach((arg, index) => {
          if (arg === '--label') {
            const value = request.argv[index + 1];
            const split = value.indexOf('=');
            labels[value.slice(0, split)] = value.slice(split + 1);
          }
        });

        await Deno.chmod(folder, 0o755);
        await Deno.remove(folder, { recursive: true });

        return outcome();
      }

      if (request.argv[0] === 'ps') {
        return outcome({ stdout: recovering ? 'helper-id\n' : '' });
      }

      if (request.argv.includes('inspect')) {
        return outcome({
          stdout: JSON.stringify([
            { Id: 'helper-id', Name: '/helper', Config: { Labels: labels } },
          ]),
        });
      }

      if (request.argv[0] === 'rm') {
        if (!recovering) {
          return outcome({ exitCode: 1, stderr: 'daemon unavailable' });
        }

        assertEquals(request.argv[2], 'helper-id');
        recovered += 1;

        return outcome();
      }

      throw new Error('Unexpected recovery request');
    },
  };

  try {
    assertEquals(
      (await RemoveDisposableFolder.execute({ folder, project, runner })).complete,
      false,
    );

    assertEquals(labels['dev.ace.root-cleanup'], 'true');
    recovering = true;
    const docker = createDocker({ runner, signal: new AbortController().signal });
    assertEquals(
      (await resultOf(() => Recover.execute({ docker, project, earlier: [] }))).success,
      true,
    );

    assertEquals(recovered, 1);
    assertEquals(await Deno.lstat(labels['dev.ace.owner']).catch(() => null), null);
  } finally {
    await Deno.chmod(folder, 0o755).catch(() => {});
    await Deno.remove(base, { recursive: true });
    const owner = labels['dev.ace.owner'];

    if (owner) {
      await Deno.remove(owner).catch(() => {});
      await Deno.remove(`${owner}.${encodeURIComponent(project)}.json`).catch(() => {});
    }
  }
});

// The ordinary suite supplies a same-device mount-table entry. The live check runs these
// same regressions in a private user/mount namespace with ACE_NESTED_BIND_TEST=1.
async function nestedMount(source: string, target: string): Promise<() => Promise<void>> {
  await Deno.mkdir(target, { recursive: true });

  if (Deno.env.get('ACE_NESTED_BIND_TEST') === '1') {
    const mounted = await new Deno.Command('/bin/sh', {
      args: ['-c', 'mount --bind "$1" "$2"', 'mount', source, target],
    }).output();

    assertEquals(mounted.code, 0, new TextDecoder().decode(mounted.stderr));

    return async () => {
      const unmounted = await new Deno.Command('/bin/sh', {
        args: ['-c', 'umount -- "$1"', 'umount', target],
      }).output();

      assertEquals(unmounted.code, 0, new TextDecoder().decode(unmounted.stderr));
    };
  }

  await Deno.writeTextFile(join(target, 'sentinel'), 'mounted sentinel');
  const original = Deno.Command;

  const escaped = target
    .replaceAll('\\', '\\134')
    .replaceAll(' ', '\\040')
    .replaceAll('\t', '\\011')
    .replaceAll('\n', '\\012');

  Deno.Command = class extends original {
    private mountTable: boolean;

    constructor(command: string | URL, options?: Deno.CommandOptions) {
      super(command, options);
      this.mountTable =
        options?.args?.some(
          (arg) => arg === 'exec cat /proc/self/mountinfo' || arg === 'exec /sbin/mount',
        ) ?? false;
    }

    override output(): Promise<Deno.CommandOutput> {
      if (this.mountTable) {
        return Promise.resolve({
          code: 0,
          success: true,
          signal: null,
          stdout: Uint8Array.from(
            new TextEncoder().encode(
              Deno.build.os === 'linux'
                ? `1 0 0:1 / / rw - tmpfs tmpfs rw\n123456 1 0:1 / ${escaped} rw - tmpfs tmpfs rw\n`
                : `root on / (apfs)\nfixture on ${target} (bind)\n`,
            ),
          ),
          stderr: new Uint8Array(),
        });
      }

      return super.output();
    }
  };

  return () => {
    Deno.Command = original;

    return Promise.resolve();
  };
}

Deno.test('nested bind mount blocks host deletion and Git worktree removal', async () => {
  const { remainingPaths } = await import('@/infrastructure/rootCleanup.ts');
  const { RemoveDisposableFolder } = await import('@/stacks/operations/removeDisposableFolder.ts');

  const { createGit } = await import('@/git/git.ts');
  const { RemoveWorktree } = await import('@/git/operations/removeWorktree.ts');
  const { base, project } = await createRepositoryProject('root-nested-mount');
  const folder = join(base, 'disposable');
  const source = join(base, 'outside');
  const target = join(folder, 'nested mount');
  await Deno.mkdir(source);
  await Deno.writeTextFile(join(source, 'sentinel'), 'mounted sentinel');
  await git(project, 'worktree', 'add', '--detach', folder, 'HEAD');
  const unmount = await nestedMount(source, target);
  const originalMode = (await Deno.stat(join(source, 'sentinel'))).mode;
  assertEquals((await Deno.stat(target)).dev, (await Deno.stat(source)).dev);
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);
      throw new Error('No command may traverse a nested mount');
    },
  };

  try {
    const result = await RemoveDisposableFolder.execute({ folder, project: 'test', runner });
    assertEquals(result.complete, false);
    assert(result.remaining.includes(target));
    assertEquals(await Deno.readTextFile(join(target, 'sentinel')), 'mounted sentinel');
    const left = await remainingPaths(folder);
    assert(left.includes(target));
    assert(
      !left.includes(join(target, 'sentinel')),
      'diagnostics must not enumerate mounted contents',
    );

    const removed = await resultOf(() =>
      RemoveWorktree.execute({
        git: createGit({ runner, signal: new AbortController().signal }),
        repository: project,
        path: folder,
        force: true,
      }),
    );

    assertEquals(removed.success, false);
    assertEquals(requests, []);
    assertEquals(await Deno.readTextFile(join(source, 'sentinel')), 'mounted sentinel');
    assertEquals((await Deno.stat(join(source, 'sentinel'))).mode, originalMode);
  } finally {
    await unmount();
    await git(project, 'worktree', 'remove', '--force', folder).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('nested bind mount blocks deploy preliminary removal and chmod', async () => {
  const { base, project } = await createRepositoryProject('root-deploy-nested-mount');
  const temporary = join(base, 'tmp');
  const source = join(base, 'outside');
  await Deno.mkdir(temporary);
  await Deno.mkdir(source);
  await Deno.writeTextFile(join(source, 'sentinel'), 'mounted sentinel');
  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    `${await Deno.readTextFile(join(project, 'ace.yaml'))}\ndeploy:\n  test: { argv: [sh, script.sh], tags: off }\n`,
  );

  await Deno.writeTextFile(join(project, 'script.sh'), 'true\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-qm', 'deploy');
  await git(base, 'init', '-q', '--bare', join(base, 'origin.git'));
  await git(project, 'remote', 'add', 'origin', join(base, 'origin.git'));
  await git(project, 'push', '-q', 'origin', 'main');
  const real = createProcessRunner();
  const requests: ProcessRequest[] = [];
  let unmount: (() => Promise<void>) | undefined;
  let worktree = '';
  let target = '';

  const runner: ProcessRunner = {
    async run(request) {
      requests.push(request);

      if (request.executable === 'git') {
        return real.run(request);
      }

      if (request.executable === '/bin/sh' && request.output === 'stream') {
        worktree = request.cwd;
        target = join(worktree, 'nested mount');
        unmount = await nestedMount(source, target);

        return outcome();
      }

      throw new Error('No chmod or helper may run over a nested mount');
    },
  };

  const previous = Deno.env.get('TMPDIR');
  Deno.env.set('TMPDIR', temporary);

  try {
    const result = await runAce({
      args: ['deploy', 'test', 'main', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(result.code, 6, result.stdout);
    assertStringIncludes(result.stdout, target);
    assertEquals(await Deno.readTextFile(join(target, 'sentinel')), 'mounted sentinel');
    assertEquals(await Deno.readTextFile(join(source, 'sentinel')), 'mounted sentinel');
    assert(
      !requests.some(
        (r) =>
          r.argv.includes('remove') ||
          r.argv.some((arg) => arg.includes('chmod')) ||
          r.executable === 'docker',
      ),
    );
  } finally {
    if (previous === undefined) {
      Deno.env.delete('TMPDIR');
    } else {
      Deno.env.set('TMPDIR', previous);
    }

    await unmount?.();

    if (worktree) {
      await git(project, 'worktree', 'remove', '--force', worktree).catch(() => {});
    }

    await Deno.remove(base, { recursive: true });
  }
});
