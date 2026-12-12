import { assertEquals, assertRejects } from '@std/assert';
import { dirname, join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/docker.ts';
import { createGit } from '@/git/git.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { Prune } from '@/workspaces/operations/prune.ts';
import { Remove } from '@/workspaces/operations/remove.ts';
import { worktreeUsers } from '@/workspaces/queries/worktreeUsers.ts';
import { fakeDocker, named, testRoot } from '@/workspaces/tests/fakes.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

const manifest = (id: string) =>
  [
    'schemaVersion: 1',
    `project: { id: ${id} }`,
    'compose: { files: [compose.yaml] }',
    'defaults: { services: [web] }',
    'resources: { volumes: { cache: { persistent: false } } }',
  ].join('\n');

const compose = 'services:\n  web:\n    image: nginx\n';

type Folders = { root: string; top: string; worktree: string };

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const { success, stderr } = await new Deno.Command('git', { args, cwd }).output();

  if (!success) {
    throw new Error(new TextDecoder().decode(stderr));
  }
}

async function present(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(() => null)) !== null;
}

// A repository `acme` with a project in each of `paths` (`.` is the top), committed, and its
// worktree `fix` in `acme-workspaces`, where each project has its `.ace` folder.
async function withRepository(
  paths: string[],
  run: (folders: Folders) => Promise<void>,
): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'shared-' }));
  const top = join(root, 'acme');
  const worktree = join(root, 'acme-workspaces', 'fix');

  try {
    for (const path of paths) {
      await write(join(top, path, 'ace.yaml'), manifest(path === '.' ? 'acme' : path));
      await write(join(top, path, 'compose.yaml'), compose);
    }

    await write(join(top, '.gitignore'), '.env\n');
    await write(join(top, 'docs', 'readme.txt'), 'acme\n');
    await git(top, 'init', '--quiet', '--initial-branch=main');
    await git(top, 'config', 'user.email', 'fixture@example.test');
    await git(top, 'config', 'user.name', 'Fixture');
    await git(top, 'add', '.');
    await git(top, 'commit', '--quiet', '-m', 'fixture');
    await git(top, 'worktree', 'add', '--quiet', '-b', 'ace/fix', worktree);

    for (const path of paths) {
      await write(join(worktree, path, '.ace', '.gitignore'), '*\n');
    }

    await run({ root, top, worktree });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const stackOf = (worktree: string, project: string, path = project) =>
  FetchComposeName.execute({ project, workspace: 'fix', folder: join(worktree, path) });

// The objects each stack has: a container running from its folder, a network and a volume.
function objectsOf(stack: string, folder: string, prefix: string): Record<string, Inspection[]> {
  const labels = { [stackLabel]: stack };

  return {
    container: [named(`/${prefix}-web-1`, { ...labels, [directoryLabel]: folder })],
    network: [named(`${prefix}_default`, labels)],
    volume: [named(`${prefix}_cache`, { ...labels, 'com.docker.compose.volume': 'cache' })],
  };
}

// What Docker answers: by the label of one stack, that stack's objects; by the label alone, all.
function dockerOf(stacks: Record<string, Inspection[]>[], failing = false) {
  return fakeDocker({
    listed: (kind, label) => {
      const all = stacks.flatMap((objects) => objects[kind] ?? []);

      if (label === stackLabel) {
        return failing ? null : all;
      }

      return all.filter((object) => `${stackLabel}=${object.Labels?.[stackLabel]}` === label);
    },
  });
}

function tracingNotices() {
  const notices: Record<string, unknown>[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'api',
    workspaceId: 'fix',
    report: {},
    emit: ({ event, context }) => {
      if (event === 'notice') {
        notices.push(context as Record<string, unknown>);
      }
    },
  };

  return { trace, notices };
}

function removing(directory: string, stacks: Record<string, Inspection[]>[], failing = false) {
  const { trace, notices } = tracingNotices();
  const { docker, inspection, calls } = dockerOf(stacks, failing);
  const runner = createProcessRunner();

  const deps = {
    docker,
    inspection,
    runner,
    git: createGit({ runner, signal: new AbortController().signal }),
  };

  const input = {
    directory,
    name: 'fix',
    confirmed: true,
    deleteData: false,
    discardSource: false,
  };

  const run = (given: Partial<typeof input>) =>
    runWithTrace(trace, () => Remove.execute({ ...deps, ...input, ...given }));

  return {
    remove: (given: Partial<typeof input> = {}) => run(given),
    refusal: (given: Partial<typeof input> = {}) => assertRejects(() => run(given), Rejection),
    calls,
    notices,
    report: trace.report,
  };
}

const removals = (calls: string[]) =>
  calls.filter((call) => /^(rm|network rm|volume rm) /.test(call));

const apiRemovals = ['rm --force api-web-1', 'network rm api_default', 'volume rm api_cache'];

const kept = (
  worktree: string,
  projects: string[],
  known = true,
  failure: string | null = null,
) => ({
  id: 'workspace_worktree_kept',
  workspace: 'fix',
  folder: worktree,
  projects,
  project: 'api',
  known,
  failure,
});

Deno.test('the Compose name the users are found by is the one Resolve gives the stack', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const resolved = await Select.execute({ directory: join(top, 'api'), workspace: 'fix' });

    const { inspection } = dockerOf([
      objectsOf(resolved.composeProject, join(worktree, 'api'), 'api'),
    ]);

    const runner = createProcessRunner();

    assertEquals(resolved.workspaceRoot, join(worktree, 'api'));
    assertEquals(resolved.composeProject, await stackOf(worktree, 'api'));

    assertEquals(
      await worktreeUsers({
        top,
        worktreeRoot: worktree,
        workspace: 'fix',
        projectPath: 'web',
        git: createGit({ runner, signal: new AbortController().signal }),
        inspection,
      }),
      [{ projectId: 'api', projectPath: 'api', composeProject: resolved.composeProject }],
    );
  }),
);

Deno.test('the last project of the worktree removes the whole worktree', () =>
  withRepository(['api', 'web'], async ({ root, top, worktree }) => {
    const api = objectsOf(await stackOf(worktree, 'api'), join(worktree, 'api'), 'api');
    const { remove, calls, notices, report } = removing(join(top, 'api'), [api]);

    const removed = await remove();

    assertEquals(removed.folder, worktree);
    assertEquals(removed.worktrees, [worktree]);
    assertEquals(removed.branchesLeft, [{ repository: 'project', branch: 'ace/fix' }]);
    assertEquals(removals(calls), apiRemovals);
    assertEquals(await present(worktree), false);
    assertEquals(await Array.fromAsync(Deno.readDir(join(root, 'acme-workspaces'))), []);
    assertEquals(notices, []);
    assertEquals(report.worktreeKept, undefined);
  }),
);

Deno.test('a project that is not the last removes only its own objects and files', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const api = objectsOf(await stackOf(worktree, 'api'), join(worktree, 'api'), 'api');
    const web = objectsOf(await stackOf(worktree, 'web'), join(worktree, 'web'), 'web');

    await write(join(top, 'api', '.env'), 'PORT=1\n');
    await write(join(worktree, 'api', '.env'), 'PORT=1\n');
    await write(join(worktree, 'web', '.env'), 'PORT=2\n');
    // Unsaved work elsewhere in the worktree does not refuse: no source is deleted.
    await write(join(worktree, 'docs', 'notes.txt'), 'mine\n');

    const { remove, calls, notices, report } = removing(join(top, 'api'), [api, web]);
    const removed = await remove();

    assertEquals(removed.folder, worktree);
    assertEquals(removed.worktrees, []);
    assertEquals(removed.branchesLeft, []);
    assertEquals(removed.containers, ['api-web-1']);
    assertEquals(removals(calls), apiRemovals);

    assertEquals(await present(join(worktree, 'api', '.ace')), false);
    assertEquals(await present(join(worktree, 'api', '.env')), false);
    assertEquals(await present(join(worktree, 'api', 'ace.yaml')), true);
    assertEquals(await present(join(worktree, 'web', '.ace', '.gitignore')), true);
    assertEquals(await Deno.readTextFile(join(worktree, 'web', '.env')), 'PORT=2\n');
    assertEquals(await Deno.readTextFile(join(worktree, 'docs', 'notes.txt')), 'mine\n');
    assertEquals(await present(join(top, 'api', '.env')), true);

    assertEquals(notices, [kept(worktree, ['web'])]);
    assertEquals(report.worktreeKept, [{ folder: worktree, usedBy: ['web'] }]);
  }),
);

Deno.test('an ace.yaml Ace cannot read keeps the worktree', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const api = objectsOf(await stackOf(worktree, 'api'), join(worktree, 'api'), 'api');

    await Deno.chmod(join(worktree, 'web', 'ace.yaml'), 0o000);
    await Deno.chmod(join(top, 'web', 'ace.yaml'), 0o000);

    const { remove, calls, notices, report } = removing(join(top, 'api'), [api]);

    try {
      await remove();
    } finally {
      await Deno.chmod(join(worktree, 'web', 'ace.yaml'), 0o644);
      await Deno.chmod(join(top, 'web', 'ace.yaml'), 0o644);
    }

    assertEquals(removals(calls), apiRemovals);
    assertEquals(await present(join(worktree, 'web', 'ace.yaml')), true);
    assertEquals(await present(join(worktree, 'api', '.ace')), false);
    assertEquals(notices, [kept(worktree, ['web'], false)]);
    assertEquals(report.worktreeKept, [{ folder: worktree, usedBy: ['web'] }]);
  }),
);

Deno.test('Docker failing while the users are looked for keeps the worktree', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const api = objectsOf(await stackOf(worktree, 'api'), join(worktree, 'api'), 'api');
    const { remove, calls, notices, report } = removing(join(top, 'api'), [api], true);

    await remove();

    assertEquals(removals(calls), apiRemovals);
    assertEquals(await present(join(worktree, 'web', 'ace.yaml')), true);
    assertEquals(notices, [kept(worktree, [], false, 'docker_unavailable')]);
    assertEquals(report.worktreeKept, [{ folder: worktree, usedBy: [] }]);
  }),
);

Deno.test('while the worktree stays, the flags act only on this project', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const apiStack = await stackOf(worktree, 'api');
    const api = objectsOf(apiStack, join(worktree, 'api'), 'api');
    const web = objectsOf(await stackOf(worktree, 'web'), join(worktree, 'web'), 'web');

    // A volume ace.yaml does not call disposable holds data.
    api.volume.push(named('api_db', { [stackLabel]: apiStack, 'com.docker.compose.volume': 'db' }));

    await write(join(top, 'api', '.env'), 'PORT=1\n');
    await write(join(worktree, 'api', '.env'), 'PORT=9\n');
    await write(join(worktree, 'docs', 'notes.txt'), 'mine\n');

    const { remove, refusal, calls } = removing(join(top, 'api'), [api, web]);

    const data = await refusal();
    assertEquals(
      data.errors.map(({ id }) => id),
      ['data_deletion_not_authorized'],
    );

    // The edited copy is this project's own work.
    const dirty = await refusal({ deleteData: true });
    assertEquals(
      dirty.errors.map(({ id }) => id),
      ['workspace_dirty'],
    );

    assertEquals(dirty.details?.stderr, 'api/.env');
    assertEquals(removals(calls), []);

    await remove({ deleteData: true, discardSource: true });

    assertEquals(removals(calls), [...apiRemovals, 'volume rm api_db']);
    assertEquals(await present(join(worktree, 'api', '.env')), false);
    assertEquals(await Deno.readTextFile(join(worktree, 'docs', 'notes.txt')), 'mine\n');
    assertEquals(await present(join(worktree, 'web', '.ace', '.gitignore')), true);
  }),
);

Deno.test('a project at the top with no other ace.yaml never asks who else uses the worktree', () =>
  withRepository(['.'], async ({ top, worktree }) => {
    const acme = objectsOf(await stackOf(worktree, 'acme', ''), worktree, 'acme');
    const { remove, calls, notices } = removing(top, [acme]);

    await remove();

    assertEquals(
      calls.filter((call) => call.endsWith(` ${stackLabel}`)),
      [],
    );

    assertEquals(removals(calls), [
      'rm --force acme-web-1',
      'network rm acme_default',
      'volume rm acme_cache',
    ]);

    assertEquals(await present(worktree), false);
    assertEquals(notices, []);
  }),
);

Deno.test('a project at the top keeps the worktree a project below it still uses', () =>
  withRepository(['.', 'web'], async ({ top, worktree }) => {
    const acme = objectsOf(await stackOf(worktree, 'acme', ''), worktree, 'acme');
    const web = objectsOf(await stackOf(worktree, 'web'), join(worktree, 'web'), 'web');
    const { remove, notices } = removing(top, [acme, web]);

    await remove();

    assertEquals(await present(join(worktree, '.ace')), false);
    assertEquals(await present(join(worktree, 'web', '.ace', '.gitignore')), true);
    assertEquals(notices, [{ ...kept(worktree, ['web']), project: 'acme' }]);
  }),
);

function pruning(directory: string, stacks: Record<string, Inspection[]>[]) {
  const { trace } = tracingNotices();
  const { docker, inspection, calls } = dockerOf(stacks);

  const input = {
    directory,
    volumes: false,
    images: false,
    apply: false,
    confirmed: true,
    shown: undefined,
    listed: undefined,
  };

  return {
    prune: () => runWithTrace(trace, () => Prune.execute({ docker, inspection, ...input })),
    calls,
  };
}

Deno.test('prune sees no leftover while the shared worktree is there', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const api = objectsOf(await stackOf(worktree, 'api'), join(worktree, 'api'), 'api');
    const web = objectsOf(await stackOf(worktree, 'web'), join(worktree, 'web'), 'web');

    assertEquals((await pruning(join(top, 'api'), [api, web]).prune()).stacks, []);
    assertEquals((await pruning(join(top, 'web'), [api, web]).prune()).stacks, []);
  }),
);

Deno.test('after the worktree is deleted by hand, each prune sees only its own stack', () =>
  withRepository(['api', 'web'], async ({ top, worktree }) => {
    const apiStack = await stackOf(worktree, 'api');
    const webStack = await stackOf(worktree, 'web');
    const api = objectsOf(apiStack, join(worktree, 'api'), 'api');
    const web = objectsOf(webStack, join(worktree, 'web'), 'web');

    await Deno.remove(worktree, { recursive: true });
    await git(top, 'worktree', 'prune');

    const listed = async (path: string) =>
      (await pruning(join(top, path), [api, web]).prune()).stacks.map(
        ({ composeProject, owner, containers }) => ({ composeProject, owner, containers }),
      );

    assertEquals(await listed('api'), [
      { composeProject: apiStack, owner: 'leftover', containers: ['api-web-1'] },
    ]);

    assertEquals(await listed('web'), [
      { composeProject: webStack, owner: 'leftover', containers: ['web-web-1'] },
    ]);
  }),
);

// What is left of a stack that is down: its volume, and no container to say where it ran.
const volumeOf = (stack: string): Record<string, Inspection[]> => ({
  container: [],
  network: [],
  volume: [named(`${stack}_cache`, { [stackLabel]: stack })],
});

Deno.test(
  'prune leaves the stacks of the other worktrees Git records, wherever their folders are',
  () =>
    withRepository(['.'], async ({ root, top }) => {
      const thread = join(root, 'threads', 'thread-1');
      const side = join(root, 'threads', 'acme-workspaces', 'side');
      const removed = join(root, 'threads', 'thread-2');

      await git(top, 'worktree', 'add', '--quiet', '-b', 'thread-1', thread);
      await git(top, 'worktree', 'add', '--quiet', '-b', 'ace/side', side);
      await git(top, 'worktree', 'add', '--quiet', '-b', 'thread-2', removed);
      await Deno.remove(removed, { recursive: true });

      const stack = (workspace: string, folder: string) =>
        FetchComposeName.execute({ project: 'acme', workspace, folder });

      const ofThread = await stack('default', thread);
      const ofSide = await stack('side', side);
      const ofRemoved = await stack('default', removed);
      const { trace } = tracingNotices();

      const { docker, inspection } = dockerOf(
        [ofThread, ofSide, ofRemoved, 'ace-acme-idle-55555555'].map(volumeOf),
      );

      const pruned = await runWithTrace(trace, () =>
        Prune.execute({
          docker,
          inspection,
          directory: top,
          volumes: true,
          images: false,
          apply: false,
          confirmed: true,
          shown: undefined,
          listed: undefined,
        }),
      );

      // A worktree whose folder is gone keeps nothing; a name no folder gives stays unknown.
      assertEquals(
        pruned.stacks.map(({ composeProject, owner, volumes }) => [composeProject, owner, volumes]),
        [
          ['ace-acme-idle-55555555', 'unknown', ['ace-acme-idle-55555555_cache']],
          [ofRemoved, 'unknown', [`${ofRemoved}_cache`]],
        ].sort(([first], [second]) => String(first).localeCompare(String(second))),
      );
    }),
);
