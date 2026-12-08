import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fakeDocker.ts';
import { composeText, createProject, runAce } from './helpers/derivedProject.ts';

const ace = (cwd: string, ...args: string[]) =>
  runAce({ args: [...args, '--json'], cwd, runner: fakeStack().runner });

// What a folder workspace gets: `.env`, a service's `env_file` and `compose.environmentFiles`.
const files = ['.env', 'config/web.env', 'config/shop.env'];

async function withEnvironment(name: string) {
  const { base, project } = await createProject(`folder-env-${name}`);
  const manifest = await Deno.readTextFile(join(project, 'ace.yaml'));

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifest.replace(
      'files: [compose.yaml]',
      'files: [compose.yaml], environmentFiles: [config/shop.env]',
    ),
  );

  await Deno.writeTextFile(
    join(project, 'compose.yaml'),
    composeText.replace('  store:\n', '    env_file: config/web.env\n  store:\n'),
  );

  await Deno.mkdir(join(project, 'config'));

  for (const file of files) {
    await Deno.writeTextFile(join(project, file), `FROM=${file}\n`);
  }

  const workspace = join(base, 'shop-workspaces', 'feature');
  const created = await ace(project, 'workspace', 'create', 'feature');

  assertEquals(created.code, 0, created.stdout);

  return { project, workspace };
}

const held = async (workspace: string, file: string) => ({
  link: (await Deno.lstat(join(workspace, file))).isSymlink,
  text: await Deno.readTextFile(join(workspace, file)),
});

Deno.test('a folder workspace gets the environment files as real copies', async () => {
  const { project, workspace } = await withEnvironment('copies');

  for (const file of files) {
    assertEquals(await held(workspace, file), { link: false, text: `FROM=${file}\n` });
  }

  const removed = await ace(project, 'workspace', 'remove', 'feature', '--yes', '--delete-data');

  assertEquals(removed.code, 0, removed.stdout);

  for (const file of files) {
    assertEquals(await Deno.readTextFile(join(project, file)), `FROM=${file}\n`);
  }
});

for (const command of ['up', 'down']) {
  Deno.test(
    `${command} restores a missing copy of a folder one and keeps an edited one`,
    async () => {
      const { project, workspace } = await withEnvironment(`restore-${command}`);

      await Deno.writeTextFile(join(workspace, '.env'), 'OWN=1\n');
      await Deno.remove(join(workspace, 'config/web.env'));

      const ran = await ace(project, command, '-w', 'feature');

      assertEquals(ran.code, 0, ran.stdout);
      assertEquals((await held(workspace, '.env')).text, 'OWN=1\n');
      assertEquals((await held(workspace, 'config/web.env')).text, 'FROM=config/web.env\n');
    },
  );
}
