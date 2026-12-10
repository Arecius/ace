import { assertEquals } from '@std/assert';
import { dirname, join } from '@std/path';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

// A fake Docker whose Compose, as the real one, refuses to run while a file it reads is missing.
function needing(files: string[]): ProcessRunner {
  const { runner } = fakeStack();

  return withRealGit({
    run: async (request) => {
      if (request.executable === 'docker' && request.argv[0] === 'compose') {
        const named = request.argv.indexOf('--project-directory');

        for (const file of named < 0 ? [] : files) {
          if (!(await exists(join(request.argv[named + 1], file)))) {
            return outcome({ exitCode: 1, stderr: `env file ${file} not found` });
          }
        }
      }

      return runner.run(request);
    },
  });
}

const ace = (cwd: string, files: string[], ...args: string[]) =>
  runAce({ args: [...args, '--json'], cwd, runner: needing(files) });

// A committed project with a named workspace `feature`: the files are ignored by Git and hold their
// own name in the main checkout.
async function withWorkspace(input: {
  name: string;
  files: string[];
  manifest?: (text: string) => string;
  compose?: string[];
}) {
  const { base, project } = await createProject(input.name);
  const compose = input.compose ?? ['services:', '  web:', '    env_file: .env.web'];

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    (input.manifest ?? ((text: string) => text))(manifestText()),
  );

  await Deno.writeTextFile(join(project, 'compose.yaml'), `${compose.join('\n')}\n`);
  await Deno.writeTextFile(join(project, '.gitignore'), '.env*\n*.env\n');
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');

  for (const file of input.files) {
    await Deno.mkdir(dirname(join(project, file)), { recursive: true });
    await Deno.writeTextFile(join(project, file), `FILE=${file}\n`);
  }

  const created = await ace(project, input.files, 'workspace', 'create', 'feature');

  assertEquals(created.code, 0, created.stdout);

  return { project, workspace: join(base, 'shop-workspaces', 'feature') };
}

Deno.test('up -w copies a deleted env copy again and leaves an edited one', async () => {
  const files = ['.env', '.env.web'];
  const { project, workspace } = await withWorkspace({ name: 'restore-up', files });

  await Deno.remove(join(workspace, '.env.web'));
  await Deno.writeTextFile(join(workspace, '.env'), 'FILE=edited\n');

  const up = await ace(project, files, 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await Deno.readTextFile(join(workspace, '.env.web')), 'FILE=.env.web\n');
  assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'FILE=edited\n');
});

Deno.test('up from inside the workspace copies it again too', async () => {
  const files = ['.env.web'];
  const { workspace } = await withWorkspace({ name: 'restore-inside', files });

  await Deno.remove(join(workspace, '.env.web'));

  const up = await ace(workspace, files, 'up');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await exists(join(workspace, '.env.web')), true);
});

Deno.test('down -w does not fail because an env copy is missing', async () => {
  const files = ['.env.web'];
  const { project, workspace } = await withWorkspace({ name: 'restore-down', files });

  assertEquals((await ace(project, files, 'up', '-w', 'feature')).code, 0);
  await Deno.remove(join(workspace, '.env.web'));

  const down = await ace(project, files, 'down', '-w', 'feature');

  assertEquals(down.code, 0, down.stdout);
  assertEquals(envelope(down.stdout).operation, 'Stacks.Down');
});

Deno.test('a declared repository gets its missing copy from the same source', async () => {
  const files = ['secrets.env'];

  const { project, workspace } = await withWorkspace({
    name: 'restore-declared',
    files,
    manifest: (text) =>
      `${text}\nrepositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: secrets.env, destination: secrets.env, workspaceSource: primary }] } }`,
    compose: ['services:', '  web:', '    image: nginx'],
  });

  await Deno.remove(join(workspace, 'secrets.env'));

  const up = await ace(project, files, 'up', '-w', 'feature');

  assertEquals(up.code, 0, up.stdout);
  assertEquals(await Deno.readTextFile(join(workspace, 'secrets.env')), 'FILE=secrets.env\n');
});

Deno.test('a folder workspace gets its missing Compose environment file again', async () => {
  const files = ['stack.env'];

  const { project, workspace } = await withWorkspace({
    name: 'restore-folder',
    files,
    manifest: (text) =>
      `${text.replace('files: [compose.yaml]', '$&, environmentFiles: [stack.env]')}\nworkspaces: { mode: directory }`,
    compose: ['services:', '  web:', '    image: nginx'],
  });

  await Deno.remove(join(workspace, 'stack.env'));

  const down = await ace(project, files, 'down', '-w', 'feature');

  assertEquals(down.code, 0, down.stdout);
  assertEquals(await Deno.readTextFile(join(workspace, 'stack.env')), 'FILE=stack.env\n');
});
