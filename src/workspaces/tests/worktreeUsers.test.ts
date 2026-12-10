import { assertEquals, assertRejects } from '@std/assert';
import { dirname, join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import type { Inspection } from '@/docker/docker.ts';
import { createGit } from '@/git/git.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { usersAmong, worktreeUsers } from '@/workspaces/queries/worktreeUsers.ts';
import { fakeDocker, named, testRoot } from '@/workspaces/tests/fakes.ts';

const stackLabel = 'com.docker.compose.project';

// The names the projects of `/srv/acme-workspaces/fix` have: the last part hashes each one's folder.
const apiStack = 'ace-api-fix-a051103b';
const webStack = 'ace-web-fix-764416c6';
const adminStack = 'ace-api-admin-fix-8517a7a2';
const topStack = 'ace-acme-fix-8adf17bc';

const api = { projectId: 'api', projectPath: 'api' };
const web = { projectId: 'web', projectPath: 'web' };
const admin = { projectId: 'api-admin', projectPath: 'api-admin' };

const among = (input: Partial<Parameters<typeof usersAmong>[0]>) =>
  usersAmong({
    projects: [web, api],
    stacks: new Set([apiStack, webStack]),
    worktreeRoot: '/srv/acme-workspaces/fix',
    workspace: 'fix',
    projectPath: 'api',
    ...input,
  });

Deno.test('usersAmong finds nobody else when only this project has objects', async () => {
  assertEquals(await among({ stacks: new Set([apiStack]) }), []);
});

Deno.test('usersAmong leaves out this project, whose objects do not count', async () => {
  assertEquals(await among({}), [{ ...web, composeProject: webStack }]);
});

Deno.test('usersAmong lists two other users by path', async () => {
  assertEquals(
    await among({
      projects: [web, api, admin],
      stacks: new Set([webStack, adminStack, apiStack]),
      projectPath: 'tools',
    }),
    [
      { ...api, composeProject: apiStack },
      { ...admin, composeProject: adminStack },
      { ...web, composeProject: webStack },
    ],
  );

  assertEquals(
    await among({ projects: [web, api, admin], stacks: new Set([webStack, adminStack]) }),
    [
      { ...admin, composeProject: adminStack },
      { ...web, composeProject: webStack },
    ],
  );
});

Deno.test('usersAmong never takes the objects of api-admin for api, nor the reverse', async () => {
  const input = { projects: [api, admin], projectPath: 'web' };

  assertEquals(await among({ ...input, stacks: new Set([adminStack]) }), [
    { ...admin, composeProject: adminStack },
  ]);

  assertEquals(await among({ ...input, stacks: new Set([apiStack]) }), [
    { ...api, composeProject: apiStack },
  ]);
});

Deno.test('usersAmong knows the project at the top, however its path is spelled', async () => {
  const input = {
    projects: [{ projectId: 'acme', projectPath: '.' }, web],
    stacks: new Set([topStack, webStack]),
  };

  assertEquals(await among({ ...input, projectPath: '' }), [{ ...web, composeProject: webStack }]);

  assertEquals(await among({ ...input, projectPath: 'web/' }), [
    { projectId: 'acme', projectPath: '.', composeProject: topStack },
  ]);
});

const manifest = (id: string) =>
  [
    'schemaVersion: 1',
    `project: { id: ${id} }`,
    'compose: { files: [compose.yaml] }',
    'defaults: { services: [web] }',
  ].join('\n');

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

// A repository `acme` with the projects `api` and `web`, and the worktree `fix` of it.
async function withRepository(
  run: (folders: { top: string; worktreeRoot: string }) => Promise<void>,
): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'users-' }));
  const top = join(root, 'acme');
  const worktreeRoot = join(root, 'acme-workspaces', 'fix');

  try {
    await write(join(top, 'api', 'ace.yaml'), manifest('api'));
    await write(join(top, 'web', 'ace.yaml'), manifest('web'));
    await write(join(top, '.gitignore'), 'ignored/\n');
    await git(top, 'init', '--quiet', '--initial-branch=main');
    await git(top, 'config', 'user.email', 'fixture@example.test');
    await git(top, 'config', 'user.name', 'Fixture');
    await git(top, 'add', '.');
    await git(top, 'commit', '--quiet', '-m', 'fixture');
    await git(top, 'worktree', 'add', '--quiet', '-b', 'fix', worktreeRoot);

    await run({ top, worktreeRoot });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const stackOf = (worktreeRoot: string, project: string, path = project) =>
  FetchComposeName.execute({ project, workspace: 'fix', folder: join(worktreeRoot, path) });

function reading(
  folders: { top: string; worktreeRoot: string },
  objects: Record<string, Inspection[]>,
) {
  const { inspection, calls } = fakeDocker({ listed: (kind) => objects[kind] ?? [] });
  const runner = createProcessRunner();

  return {
    users: () =>
      worktreeUsers({
        ...folders,
        workspace: 'fix',
        projectPath: 'api',
        git: createGit({ runner, signal: new AbortController().signal }),
        inspection,
      }),
    calls,
  };
}

const of = (stack: string) => named(`${stack}-object`, { [stackLabel]: stack });

Deno.test('worktreeUsers asks Docker for containers, networks and volumes', () =>
  withRepository(async (folders) => {
    const webName = await stackOf(folders.worktreeRoot, 'web');

    for (const kind of ['container', 'network', 'volume']) {
      const { users, calls } = reading(folders, { [kind]: [of(webName)] });

      assertEquals(await users(), [{ ...web, composeProject: webName }]);

      assertEquals(calls, [
        `list container ${stackLabel}`,
        `list network ${stackLabel}`,
        `list volume ${stackLabel}`,
      ]);
    }
  }),
);

// The ace.yaml of `project` in both checkouts, with its Compose project directory at `directory`.
async function runFrom(folders: { top: string; worktreeRoot: string }, project: string) {
  for (const checkout of [folders.top, folders.worktreeRoot]) {
    await write(
      join(checkout, project, 'ace.yaml'),
      manifest(project).replace(
        'compose: { files: [compose.yaml] }',
        'compose: { files: [compose.yaml], projectDirectory: .. }',
      ),
    );
  }
}

Deno.test(
  'worktreeUsers names another project after its ace.yaml folder, not its stack folder',
  () =>
    withRepository(async (folders) => {
      await runFrom(folders, 'web');
      const fromTop = await stackOf(folders.worktreeRoot, 'web', '.');
      const fromFolder = await stackOf(folders.worktreeRoot, 'web');

      assertEquals(await reading(folders, { container: [of(fromFolder)] }).users(), [
        { ...web, composeProject: fromFolder },
      ]);

      assertEquals(await reading(folders, { container: [of(fromTop)] }).users(), []);
    }),
);

Deno.test('worktreeUsers leaves out an ace.yaml in a folder workspace inside the repository', () =>
  withRepository(async (folders) => {
    const old = join(folders.top, 'web-workspaces', 'old');
    const marker = { schemaVersion: 1, project: 'web', workspace: 'old', primaryRoot: old };

    await write(join(old, 'ace.yaml'), manifest('admin'));
    await write(join(old, '.ace', 'workspace.json'), JSON.stringify(marker));

    const oldStack = await stackOf(folders.worktreeRoot, 'admin', join('web-workspaces', 'old'));

    assertEquals(await reading(folders, { container: [of(oldStack)] }).users(), []);
  }),
);

Deno.test('worktreeUsers leaves out this project whatever folder its stack runs from', () =>
  withRepository(async (folders) => {
    await runFrom(folders, 'api');
    const own = await stackOf(folders.worktreeRoot, 'api', '.');

    assertEquals(await reading(folders, { container: [of(own)] }).users(), []);
  }),
);

Deno.test('worktreeUsers reads the ace.yaml files of the worktree and of the main checkout', () =>
  withRepository(async (folders) => {
    const { top, worktreeRoot } = folders;

    await write(join(top, 'main-only', 'ace.yaml'), manifest('main-only'));
    await write(join(worktreeRoot, 'new', 'ace.yaml'), manifest('new'));
    await write(join(top, 'ignored', 'ace.yaml'), manifest('ignored'));
    await write(join(top, 'broken', 'ace.yaml'), 'project: [');
    // The worktree's copy says the id, unless it cannot be read.
    await write(join(worktreeRoot, 'web', 'ace.yaml'), manifest('site'));
    await write(join(top, 'docs', 'ace.yaml'), manifest('docs'));
    await write(join(worktreeRoot, 'docs', 'ace.yaml'), 'project: [');

    const names = {
      mainOnly: await stackOf(worktreeRoot, 'main-only'),
      added: await stackOf(worktreeRoot, 'new'),
      ignored: await stackOf(worktreeRoot, 'ignored'),
      site: await stackOf(worktreeRoot, 'site', 'web'),
      web: await stackOf(worktreeRoot, 'web'),
      docs: await stackOf(worktreeRoot, 'docs'),
    };

    const { users } = reading(folders, { volume: Object.values(names).map(of) });

    assertEquals(await users(), [
      { projectPath: 'broken' },
      { projectId: 'docs', projectPath: 'docs', composeProject: names.docs },
      { projectId: 'main-only', projectPath: 'main-only', composeProject: names.mainOnly },
      { projectId: 'new', projectPath: 'new', composeProject: names.added },
      { projectId: 'site', projectPath: 'web', composeProject: names.site },
    ]);
  }),
);

Deno.test('usersAmong gives a project whose ace.yaml cannot be read with no id', async () => {
  const unreadable = { projectId: null, projectPath: 'web' };

  assertEquals(await among({ projects: [unreadable, api], stacks: new Set() }), [
    { projectPath: 'web' },
  ]);

  // The project's own unreadable copy never counts.
  assertEquals(
    await among({ projects: [{ projectId: null, projectPath: 'api' }], stacks: new Set() }),
    [],
  );
});

Deno.test('usersAmong looks for every id a path has, the first one found first', async () => {
  const site = { projectId: 'site', projectPath: 'web' };

  const siteStack = await FetchComposeName.execute({
    project: 'site',
    workspace: 'fix',
    folder: '/srv/acme-workspaces/fix/web',
  });

  assertEquals(await among({ projects: [site, web], stacks: new Set([webStack]) }), [
    { ...web, composeProject: webStack },
  ]);

  assertEquals(await among({ projects: [site, web], stacks: new Set([webStack, siteStack]) }), [
    { ...site, composeProject: siteStack },
  ]);

  // A readable id with no stack beside an unreadable copy: Ace cannot tell.
  assertEquals(
    await among({ projects: [web, { projectId: null, projectPath: 'web' }], stacks: new Set() }),
    [{ projectPath: 'web' }],
  );
});

Deno.test('worktreeUsers gives an ace.yaml it cannot read with no id', () =>
  withRepository(async (folders) => {
    await Deno.chmod(join(folders.worktreeRoot, 'web', 'ace.yaml'), 0o000);
    await Deno.chmod(join(folders.top, 'web', 'ace.yaml'), 0o000);

    const { users } = reading(folders, {});

    assertEquals(await users(), [{ projectPath: 'web' }]);
  }),
);

Deno.test('worktreeUsers finds the stack of the id the main checkout names', () =>
  withRepository(async (folders) => {
    await write(join(folders.worktreeRoot, 'web', 'ace.yaml'), manifest('site'));

    const webName = await stackOf(folders.worktreeRoot, 'web');
    const { users } = reading(folders, { container: [of(webName)] });

    assertEquals(await users(), [{ ...web, composeProject: webName }]);
  }),
);

Deno.test('worktreeUsers refuses to call a checkout Git cannot list unused', () =>
  withRepository(async ({ worktreeRoot }) => {
    const top = join(dirname(worktreeRoot), 'plain');

    await Deno.mkdir(top);

    const { users } = reading({ top, worktreeRoot }, {});
    const refusal = await assertRejects(users, Rejection);

    assertEquals(
      refusal.errors.map(({ id }) => id),
      ['git_failed'],
    );
  }),
);
