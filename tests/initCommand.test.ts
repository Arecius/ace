/* eslint-disable no-template-curly-in-string -- Compose interpolation (${NAME}) is what these tests read and write */
import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { createProcessRunner } from '@/infrastructure/process.ts';
import { envelope, git, runAce, testRoot } from './helpers/derivedProject.ts';

const compose = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "8080:80"
`;

async function withProject(run: (project: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const project = join(root, 'shop');

  await Deno.mkdir(project);
  await Deno.writeTextFile(join(project, 'compose.yaml'), compose);
  await git(project, 'init', '--quiet', '--initial-branch=main');

  try {
    await run(project);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function ace(project: string, ...args: string[]) {
  return runAce({ args, cwd: project, runner: createProcessRunner() });
}

Deno.test('ace plan init --json gives the file and the edits, and writes nothing', () =>
  withProject(async (project) => {
    const { code, stdout } = await ace(project, 'plan', 'init', '--json');
    const result = envelope(stdout);
    const data = result.result.data as { manifest: string; edits: unknown[] };

    assertEquals(code, 0);
    assertEquals(result.operation, 'Projects.Init.Plan');
    assertEquals(data.manifest.split('\n')[2], '  id: shop');

    assertEquals(data.edits, [
      {
        file: 'compose.yaml',
        service: 'web',
        reason: 'port',
        line: 5,
        old: '      - "8080:80"',
        new: '      - "127.0.0.1:${ACE_PORT_WEB:-8080}:80"',
      },
    ]);

    assertEquals((await Array.fromAsync(Deno.readDir(project))).length, 2);
  }),
);

Deno.test('ace init writes ace.yaml, says what to change, and refuses a second time', () =>
  withProject(async (project) => {
    const first = await ace(project, 'init');

    assertEquals(first.code, 0);

    assertEquals(
      first.stdout,
      [
        `Wrote ace.yaml for shop: ${join(project, 'ace.yaml')}`,
        '',
        'Change compose.yaml before ace up (Ace never edits it):',
        "Ace refuses the stack until then, as a second copy cannot share a fixed host port or a container's name.",
        '  compose.yaml:5 (web): publish through the variable',
        '    -       - "8080:80"',
        '    +       - "127.0.0.1:${ACE_PORT_WEB:-8080}:80"',
        '',
        'Notes:',
        '  - Commit compose.yaml before ace up -w <name>: a new workspace is a worktree of the commit you are on and holds only what is committed. Commit ace.yaml too, so each branch carries its own.',
        '',
        'Next: ace up, then ace up -w <name> for a second copy.',
        '',
      ].join('\n'),
    );

    assertEquals(await Deno.readTextFile(join(project, 'compose.yaml')), compose);

    const second = await ace(project, 'init');

    assertEquals(second.code, 3);

    assertEquals(
      second.stdout,
      'manifest_exists: This folder already has an ace.yaml, and ace init never overwrites it. Edit it, or remove it and run ace init again.\n',
    );
  }),
);

Deno.test('ace init outside Git says what ace up -w will ask for', () =>
  withProject(async (project) => {
    await Deno.remove(join(project, '.git'), { recursive: true });

    const { code, stdout } = await ace(project, 'init');

    assertEquals(code, 0);

    assertEquals(
      stdout.split('\n').filter((line) => line.startsWith('  - ')),
      [
        '  - This folder is not a Git repository, so ace up -w <name> is refused. Run git init and commit your files, or set workspaces.mode: directory in ace.yaml for a stack that runs only images.',
      ],
    );
  }),
);

Deno.test('ace init refuses a Compose file it cannot read with exit code 2', () =>
  withProject(async (project) => {
    await Deno.writeTextFile(join(project, 'compose.yaml'), 'services: [web\n');

    const { code, stdout } = await ace(project, 'init', '--json');

    assertEquals(code, 2);
    assertEquals(envelope(stdout).result.errors, [{ id: 'compose_file_invalid' }]);
  }),
);
