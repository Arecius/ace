import { assertEquals } from '@std/assert';
import { createProject, fixtureProjectName, runAce, testRoot } from './helpers/derived-project.ts';
import { cleanTest } from './helpers/fixture-processes.ts';
import { composeTail, fakeStack } from './helpers/fake-docker.ts';

cleanTest('partial foreign registration does not block down', async () => {
  const { project } = await createProject('partial-foreign');
  const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'owners-' });
  const previous = Deno.env.get('ACE_SLOTS_DIR');
  Deno.env.set('ACE_SLOTS_DIR', folder);

  try {
    await Deno.writeTextFile(`${folder}/r-01234567.sock.json`, '{"project":"app-other",');
    const stack = fakeStack();
    const down = await runAce({ args: ['down', '--json'], cwd: project, runner: stack.runner });
    assertEquals(down.code, 0, down.stdout);
    assertEquals(
      stack.requests.some(({ argv }) => composeTail(argv)[0] === 'down'),
      true,
    );
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_SLOTS_DIR');
    } else {
      Deno.env.set('ACE_SLOTS_DIR', previous);
    }

    await Deno.remove(folder, { recursive: true });
  }
});

cleanTest('invalid scoped owner fails closed for its workspace only', async () => {
  const { project } = await createProject('invalid-owner');
  const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'owners-' });
  const previous = Deno.env.get('ACE_SLOTS_DIR');
  Deno.env.set('ACE_SLOTS_DIR', folder);

  try {
    const own = await fixtureProjectName('invalid-owner');
    const path = `${folder}/r-01234567.sock.${encodeURIComponent(own)}.json`;
    await Deno.writeTextFile(path, '{');

    const down = await runAce({
      args: ['down', '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(JSON.parse(down.stdout).result.errors, [{ id: 'run_owner_invalid' }]);
    await Deno.remove(path);
    await Deno.writeTextFile(`${folder}/r-01234567.sock.app-other.json`, '{');

    const other = await runAce({
      args: ['down', '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(other.code, 0, other.stdout);
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_SLOTS_DIR');
    } else {
      Deno.env.set('ACE_SLOTS_DIR', previous);
    }

    await Deno.remove(folder, { recursive: true });
  }
});
