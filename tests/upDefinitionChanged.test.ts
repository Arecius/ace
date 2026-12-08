import { assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import { createProject, envelope, manifestText, runAce } from './helpers/derivedProject.ts';

async function upped(name: string, workspace?: string) {
  const { base, project } = await createProject(name);
  const revision = { web: 'one', store: 'one' } as Record<string, string>;
  const stack = fakeStack({ configHash: (service) => revision[service] });
  const flags = workspace ? ['-w', workspace] : [];

  const up = (...more: string[]) =>
    runAce({ args: ['up', ...flags, ...more], cwd: project, runner: stack.runner });

  assertEquals((await up()).code, 0);

  const ups = () =>
    stack.requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'up').length;

  return { base, project, revision, up, ups };
}

const dataOf = (stdout: string) => envelope(stdout).result.data as Record<string, unknown>;

Deno.test(
  'an already up stack with the definition it was made from says nothing more',
  async () => {
    const { up } = await upped('definition-same');
    const again = await up('--json');

    assertEquals(Object.keys(dataOf(again.stdout)), ['alreadyRunning', 'workspace', 'services']);
  },
);

Deno.test(
  'already up says which services changed and what applies it, and starts nothing',
  async () => {
    const { revision, up, ups } = await upped('definition-changed');

    revision.web = 'two';

    const again = await up('--json');

    assertEquals(dataOf(again.stdout).definitionChanged, {
      services: ['web'],
      command: 'ace up --build',
    });

    const human = await up();

    assertStringIncludes(
      human.stdout,
      'The definition of web has changed since its containers were created; ace up --build applies it.',
    );

    assertEquals(ups(), 1);
  },
);

Deno.test(
  'in a named workspace the command names it, and the file linked in this run is said',
  async () => {
    const { base, project, revision, up } = await upped('definition-linked', 'feature');

    await Deno.writeTextFile(join(project, 'extra.yaml'), 'services: {}\n');
    await Deno.writeTextFile(
      join(project, 'ace.yaml'),
      manifestText().replace('files: [compose.yaml]', 'files: [compose.yaml, extra.yaml]'),
    );

    revision.store = 'two';

    const again = await up();
    const linked = join(base, 'shop-workspaces', 'feature', 'extra.yaml');

    assertStringIncludes(again.stderr, `Added to workspace feature: ${linked}`);
    assertStringIncludes(again.stdout, 'ace up --build -w feature applies it.');
  },
);
