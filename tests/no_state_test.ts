import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, runAce, withRealGit } from './helpers/derived-project.ts';

// Every command family but `ace deploy`, whose record is the one exception, run with HOME and
// ACE_STATE_DIR pointing at empty folders: nothing may be written to either of them, because Ace
// no longer keeps a registry, locks, journals or overlays.
Deno.test('no command family reads or writes HOME or ACE_STATE_DIR', async () => {
  const { base, project } = await createProject('nostate', [
    'tasks: { migrate: { service: web, argv: [migrate] } }',
  ]);

  const home = join(base, 'home');
  const stateDir = join(base, 'ace-state');

  await Deno.mkdir(home);
  await Deno.mkdir(stateDir);

  const previous = { HOME: Deno.env.get('HOME'), ACE_STATE_DIR: Deno.env.get('ACE_STATE_DIR') };

  Deno.env.set('HOME', home);
  Deno.env.set('ACE_STATE_DIR', stateDir);

  try {
    const stack = fakeStack();
    const runner = withRealGit(stack.runner);

    const families = [
      ['up'],
      ['up', '-w', 'feature'],
      ['status'],
      ['logs'],
      ['stop'],
      ['restart'],
      ['open', '--print'],
      ['run', 'migrate'],
      ['run'],
      ['plan', 'task', 'migrate'],
      ['plan', 'up'],
      ['workspace', 'create', 'other'],
      ['workspace', 'list'],
      ['workspace', 'path', 'other'],
      ['workspace', 'remove', 'other', '--yes', '--delete-data'],
      ['doctor'],
      ['deploys'],
      ['down'],
    ];

    for (const args of families) {
      const { code, stdout } = await runAce({ args, cwd: project, runner });

      assertEquals(code, 0, `${args.join(' ')}: ${stdout}`);
    }

    assertEquals([...Deno.readDirSync(home)], []);
    assertEquals([...Deno.readDirSync(stateDir)], []);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        Deno.env.delete(key);
      } else {
        Deno.env.set(key, value);
      }
    }
  }
});
