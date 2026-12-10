import { assertEquals } from '@std/assert';
import { dirname, join } from '@std/path';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { createGit } from '@/git/git.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import { Resolve } from '@/workspaces/operations/resolve.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { Remove } from '@/workspaces/operations/remove.ts';
import { fakeDocker, named } from '@/workspaces/tests/fakes.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import {
  composeText,
  createProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

type Answer = {
  success: boolean;
  errors: { id: string; [field: string]: unknown }[];
  data: Record<string, unknown>;
};

const answer = (stdout: string) => envelope(stdout).result as Answer;

const exists = (path: string) =>
  Deno.lstat(path).then(
    () => true,
    () => false,
  );

const composeName = (workspace: string, folder: string, project = 'shop') =>
  composeProjectName({ project, workspace, folder });

const withComposeFolder = (folder: string, files = 'compose.yaml', id = 'shop') =>
  manifestText()
    .replace('project: { id: shop }', `project: { id: ${id} }`)
    .replace(
      'compose: { files: [compose.yaml] }',
      `compose: { files: [${files}], projectDirectory: ${folder} }`,
    );

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

// A repository `acme` committed on `main`, with `files` written into it first.
async function repository(name: string, files: Record<string, string>) {
  const { base } = await createProject(`compose-folder-${name}`);
  const top = join(base, 'acme');

  await Deno.remove(join(base, 'shop'), { recursive: true });

  for (const [path, text] of Object.entries(files)) {
    await write(join(top, path), text);
  }

  await git(top, 'init', '-q', '-b', 'main');
  await git(top, 'add', '.');
  await git(top, 'commit', '-q', '-m', 'init');

  return { base, top };
}

// `acme/services/api/ace.yaml`, its Compose project directory `folder`.
async function belowTop(name: string, folder: string) {
  const { base, top } = await repository(name, {
    'services/api/ace.yaml': withComposeFolder(folder),
    'services/api/compose.yaml': composeText,
  });

  const project = join(top, 'services', 'api');
  const worktree = join(base, 'acme-workspaces', 'fix');

  return { base, top, project, worktree, inside: join(worktree, 'services', 'api') };
}

// Runs ace with a fake Docker; gives the Compose project directory and name the first Compose
// command of the run was given.
async function ace(cwd: string, ...args: string[]) {
  const stack = fakeStack();
  const run = await runAce({ args: [...args, '--json'], cwd, runner: withRealGit(stack.runner) });

  const argv = stack.requests.find(
    (request) => request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'config',
  )?.argv;

  const at = (flag: string) => (argv ? argv[argv.indexOf(flag) + 1] : undefined);

  return {
    ...run,
    composeDirectory: at('--project-directory'),
    composeProject: at('--project-name'),
  };
}

for (const { shape, folder, composeDefault, composeFix } of [
  {
    shape: '`..`',
    folder: '..',
    composeDefault: (top: string) => join(top, 'services'),
    composeFix: (worktree: string) => join(worktree, 'services'),
  },
  {
    shape: '`../..`',
    folder: '../..',
    composeDefault: (top: string) => top,
    composeFix: (worktree: string) => worktree,
  },
]) {
  Deno.test(
    `a project below the top with Compose in ${shape} is placed by its ace.yaml`,
    async () => {
      const { base, top, project, worktree, inside } = await belowTop(
        `place-${folder.length}`,
        folder,
      );

      const main = await Resolve.execute({ directory: project });

      assertEquals(main.workspaceName, 'default');
      assertEquals(main.projectRoot, project);
      assertEquals(main.projectPath, join('services', 'api'));
      assertEquals(main.workspaceRoot, project);
      assertEquals(main.worktreeRoot, top);
      assertEquals(main.project.root, composeDefault(top));
      assertEquals(Object.keys(main.manifest.repositories), ['project']);
      assertEquals(main.composeProject, await composeName('default', project));
      assertEquals(await workspacesRoot(main.manifest, project), join(base, 'acme-workspaces'));

      const up = await ace(project, 'up', '-w', 'fix');

      assertEquals(up.code, 0, up.stdout);
      assertEquals((await Deno.lstat(join(worktree, '.git'))).isFile, true);
      assertEquals(await exists(join(inside, '.ace', '.gitignore')), true);
      assertEquals(await exists(join(worktree, '.ace')), false);
      assertEquals(await exists(join(worktree, 'services', '.ace')), false);
      assertEquals(await git(worktree, 'status', '--porcelain'), '');
      assertEquals(up.composeDirectory, composeFix(worktree));
      assertEquals(up.composeProject, await composeName('fix', inside));

      for (const directory of [inside, join(inside, 'src')]) {
        await Deno.mkdir(directory, { recursive: true });

        const resolved = await Resolve.execute({ directory });

        assertEquals(resolved.workspaceName, 'fix', directory);
        assertEquals(resolved.projectRoot, project);
        assertEquals(resolved.projectPath, join('services', 'api'));
        assertEquals(resolved.workspaceRoot, inside);
        assertEquals(resolved.worktreeRoot, worktree);
        assertEquals(resolved.project.root, composeFix(worktree));
        assertEquals(resolved.composeProject, up.composeProject);
      }

      const selected = await Select.execute({ directory: project, workspace: 'fix' });

      assertEquals(selected.workspaceRoot, inside);
      assertEquals(selected.worktreeRoot, worktree);
      assertEquals(selected.composeProject, up.composeProject);

      const status = await ace(inside, 'status');

      assertEquals(status.code, 0, status.stdout);

      const removed = await ace(project, 'workspace', 'remove', 'fix', '--yes');

      assertEquals(removed.code, 0, removed.stdout);
      assertEquals(answer(removed.stdout).data.folder, worktree);
      assertEquals(answer(removed.stdout).data.worktrees, [worktree]);
      assertEquals(await exists(worktree), false);
      assertEquals((await git(top, 'worktree', 'list')).split('\n').length, 1);
    },
  );
}

Deno.test('a project at the top with Compose in a subfolder is its own checkout', async () => {
  const { base, top } = await repository('top-docker', {
    'ace.yaml': withComposeFolder('docker', 'docker/compose.yaml'),
    'docker/compose.yaml': composeText,
  });

  const worktree = join(base, 'shop-workspaces', 'fix');
  const main = await Resolve.execute({ directory: top });

  assertEquals(main.projectRoot, top);
  assertEquals(main.projectPath, '');
  assertEquals(main.workspaceRoot, top);
  assertEquals(main.worktreeRoot, top);
  assertEquals(main.project.root, join(top, 'docker'));
  assertEquals(Object.keys(main.manifest.repositories), ['project']);
  assertEquals(main.composeProject, await composeName('default', top));
  assertEquals(await workspacesRoot(main.manifest, top), join(base, 'shop-workspaces'));

  const up = await ace(top, 'up', '-w', 'fix');

  assertEquals(up.code, 0, up.stdout);
  assertEquals((await Deno.lstat(join(worktree, '.git'))).isFile, true);
  assertEquals(await exists(join(worktree, '.ace', '.gitignore')), true);
  assertEquals(await exists(join(worktree, '.ace', 'workspace.json')), false);
  assertEquals(await exists(join(worktree, 'docker', '.ace')), false);
  assertEquals(await git(worktree, 'status', '--porcelain'), '');
  assertEquals(up.composeDirectory, join(worktree, 'docker'));
  assertEquals(up.composeProject, await composeName('fix', worktree));

  for (const directory of [worktree, join(worktree, 'docker')]) {
    const resolved = await Resolve.execute({ directory });

    assertEquals(resolved.workspaceName, 'fix', directory);
    assertEquals(resolved.projectRoot, top);
    assertEquals(resolved.projectPath, '');
    assertEquals(resolved.workspaceRoot, worktree);
    assertEquals(resolved.worktreeRoot, worktree);
    assertEquals(resolved.project.root, join(worktree, 'docker'));
    assertEquals(resolved.composeProject, up.composeProject);
  }

  const removed = await ace(top, 'workspace', 'remove', 'fix', '--yes');

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(answer(removed.stdout).data.worktrees, [worktree]);
  assertEquals(await exists(worktree), false);
});

Deno.test('a Compose project directory outside the repository is refused a workspace', async () => {
  const { base, top } = await repository('outside', {
    'ace.yaml': withComposeFolder('..', 'compose.yaml'),
    'compose.yaml': composeText,
  });

  const up = await ace(top, 'up', '-w', 'fix');

  assertEquals(up.code, 3, up.stdout);
  assertEquals(
    answer(up.stdout).errors.map(({ id }) => id),
    ['compose_directory_outside_repository'],
  );

  assertEquals(await exists(join(base, 'shop-workspaces')), false);
});

Deno.test('an old folder workspace inside the repository is not another project', async () => {
  const { base, top } = await repository('old-folder', {
    'services/api/ace.yaml': manifestText(),
    'services/api/compose.yaml': composeText,
  });

  const project = join(top, 'services', 'api');
  const old = join(top, 'services', 'api-workspaces', 'old');

  await write(join(old, 'ace.yaml'), manifestText());
  await write(join(old, 'compose.yaml'), composeText);
  await write(
    join(old, '.ace', 'workspace.json'),
    JSON.stringify({ schemaVersion: 1, project: 'shop', workspace: 'old', primaryRoot: project }),
  );

  const up = await ace(project, 'up', '-w', 'fix');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await exists(join(base, 'acme-workspaces', 'fix', 'services', 'api', '.ace')), true);
});

const stackLabel = 'com.docker.compose.project';

Deno.test(
  'removal by another project keeps the worktree a Compose-folder project uses',
  async () => {
    const { base, top } = await repository('shared', {
      'services/api/ace.yaml': withComposeFolder('..', 'compose.yaml', 'api'),
      'services/api/compose.yaml': composeText,
      'web/ace.yaml': withComposeFolder('.', 'compose.yaml', 'web'),
      'web/compose.yaml': composeText,
    });

    const worktree = join(base, 'acme-workspaces', 'fix');
    const api = join(top, 'services', 'api');

    assertEquals((await ace(api, 'workspace', 'create', 'fix')).code, 0);
    assertEquals((await ace(join(top, 'web'), 'workspace', 'create', 'fix')).code, 0);

    const stack = await composeName('fix', join(worktree, 'services', 'api'), 'api');
    const labels = { [stackLabel]: stack };

    const { docker, inspection } = fakeDocker({
      listed: (kind, label) => {
        const all = kind === 'container' ? [named('/api-web-1', labels)] : [];

        return label === stackLabel ? all : all.filter(() => label === `${stackLabel}=${stack}`);
      },
    });

    const runner = createProcessRunner();

    const trace: Trace = {
      invocationId: 'invocation-1',
      projectId: 'web',
      workspaceId: 'fix',
      report: {},
      emit: () => {},
    };

    const removed = await runWithTrace(trace, () =>
      Remove.execute({
        docker,
        inspection,
        runner,
        git: createGit({ runner, signal: new AbortController().signal }),
        directory: join(top, 'web'),
        name: 'fix',
        confirmed: true,
        deleteData: false,
        discardSource: false,
      }),
    );

    assertEquals(removed.worktrees, []);
    assertEquals(trace.report.worktreeKept, [
      { folder: worktree, usedBy: [join('services', 'api')] },
    ]);

    assertEquals(await exists(join(worktree, 'web', '.ace')), false);
    assertEquals(await exists(join(worktree, 'services', 'api', '.ace', '.gitignore')), true);
  },
);
