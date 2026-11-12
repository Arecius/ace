import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { renderEnvelope } from '@/cli/output.ts';
import {
  createProcessRunner,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import {
  createMultiRepositoryProject,
  createRepositoryProject,
  git,
  runAce,
  symlink,
} from './helpers/derived-project.ts';
import { fakeStack, outcome } from './helpers/fake-docker.ts';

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

          return succeed(outcome());
        }

        if (request.executable === '/bin/sh') {
          return succeed(outcome({ exitCode: 1 }));
        }

        if (request.executable === 'docker') {
          if (request.argv[0] === 'run') {
            if (mode === 'failure') {
              return succeed(outcome({ exitCode: 1 }));
            }

            if (mode === 'timeout') {
              return succeed(outcome({ exitCode: null, timedOut: true }));
            }

            await Deno.chmod(locked, 0o755);
            const mount = request.argv[request.argv.indexOf('--mount') + 1];
            const folder = mount.match(/src=([^,]+)/)?.[1];
            assert(folder);
            await Deno.remove(folder, { recursive: true });
          }

          return succeed(outcome());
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

        return succeed(outcome());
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

        return Promise.resolve(succeed(outcome({ exitCode: 1 })));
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
  const { removeDisposableFolder } = await import('@/infrastructure/root-cleanup.ts');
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
      assertEquals((await removeDisposableFolder({ folder, project: 'test', runner })).remaining, [
        folder,
      ]);
    }

    assertEquals(await Deno.readTextFile(join(outside, 'child', 'sentinel')), 'keep');
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('a running writer prevents the helper from starting', async () => {
  const { removeDisposableFolder } = await import('@/infrastructure/root-cleanup.ts');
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
        return Promise.resolve(succeed(outcome({ stdout: 'writer\n' })));
      }

      if (request.argv.includes('inspect')) {
        return Promise.resolve(
          succeed(outcome({ stdout: JSON.stringify([{ Type: 'bind', Source: base, RW: true }]) })),
        );
      }

      if (request.argv[0] === 'rm') {
        return Promise.resolve(succeed(outcome({ exitCode: 1, stderr: 'No such container' })));
      }

      throw new Error('Writer must not overlap helper');
    },
  };

  try {
    assertEquals((await removeDisposableFolder({ folder, project: 'test', runner })).remaining, [
      folder,
      join(folder, 'file'),
    ]);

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

        return succeed(outcome());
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
  const { removeDisposableFolder } = await import('@/infrastructure/root-cleanup.ts');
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

        return succeed(outcome({ exitCode: null, timedOut: true }));
      }

      return succeed(outcome());
    },
  };

  try {
    assertEquals(await removeDisposableFolder({ folder, project: 'test', runner }), {
      complete: false,
      remaining: [],
    });
  } finally {
    await Deno.chmod(folder, 0o755).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test('existing dead-owner recovery removes a labelled cleanup helper', async () => {
  const { removeDisposableFolder } = await import('@/infrastructure/root-cleanup.ts');
  const { createDocker } = await import('@/infrastructure/docker.ts');
  const { recoverTaskRuns } = await import('@/tasks/run-owner.ts');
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

        return succeed(outcome());
      }

      if (request.argv[0] === 'ps') {
        return succeed(outcome({ stdout: recovering ? 'helper-id\n' : '' }));
      }

      if (request.argv.includes('inspect')) {
        return succeed(
          outcome({
            stdout: JSON.stringify([
              { Id: 'helper-id', Name: '/helper', Config: { Labels: labels } },
            ]),
          }),
        );
      }

      if (request.argv[0] === 'rm') {
        if (!recovering) {
          return succeed(outcome({ exitCode: 1, stderr: 'daemon unavailable' }));
        }

        assertEquals(request.argv[2], 'helper-id');
        recovered += 1;

        return succeed(outcome());
      }

      throw new Error('Unexpected recovery request');
    },
  };

  try {
    assertEquals((await removeDisposableFolder({ folder, project, runner })).complete, false);
    assertEquals(labels['dev.ace.root-cleanup'], 'true');
    recovering = true;
    const docker = createDocker({ runner, signal: new AbortController().signal });
    assertEquals((await recoverTaskRuns(docker, project, {})).success, true);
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
