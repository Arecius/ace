import { assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { createProject, envelope, fixtureProjectName, runAce } from './helpers/derivedProject.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

type Pruned = {
  composeProject: string;
  owner: 'leftover' | 'unknown';
  folder: string | null;
  measured?: string | null;
  keptVolumes?: string[];
  containers: string[];
  networks: string[];
  volumes: string[];
  images: string[];
};

const container = (project: string, folder: string) => ({
  name: `${project}-web-1`,
  project,
  service: 'web',
  status: 'running',
  hostPorts: {},
  labels: { [directoryLabel]: folder },
});

// Docker's prune: what nothing uses goes, after a listing and a question that -f skips. Here
// "nothing uses" means a stack of this project with containers that ran from a workspace folder of
// this checkout that is gone (a leftover), or with no container at all (unknown owner, listed
// apart). A stack running from elsewhere, or of another project, is never taken.
Deno.test(
  'workspace prune removes the stacks whose folder is gone, volumes only on request',
  async () => {
    const { base, project } = await createProject('prune');
    const own = await fixtureProjectName('prune');
    const gone = 'ace-shop-gone-aaaaaaaa';
    const elsewhere = 'ace-shop-default-bbbbbbbb';
    const leftover = 'ace-shop-feature-dddddddd';
    const foreign = 'ace-other-default-cccccccc';
    const goneFolder = join(base, 'shop-workspaces', 'gone');

    const stack = fakeStack({
      containers: [
        container(gone, goneFolder),
        container(elsewhere, base),
        container(own, project),
        container(foreign, goneFolder),
      ],
      objects: {
        [`network:${gone}_default`]: { [stackLabel]: gone },
        [`volume:${gone}_records`]: { [stackLabel]: gone },
        [`volume:${elsewhere}_records`]: { [stackLabel]: elsewhere },
        [`volume:${own}_records`]: { [stackLabel]: own },
        [`volume:${leftover}_records`]: { [stackLabel]: leftover },
        [`volume:${foreign}_records`]: { [stackLabel]: foreign },
      },
    });

    const prune = (...args: string[]) =>
      runAce({
        args: ['workspace', 'prune', ...args, '--json'],
        cwd: project,
        runner: stack.runner,
      });

    // Without -f, a script gets the list and a refusal; nothing is removed.
    const asked = await prune();

    assertEquals(asked.code, 2, asked.stdout);
    assertEquals(envelope(asked.stdout).result.errors, [{ id: 'confirmation_required' }]);

    const listed = (envelope(asked.stdout) as unknown as { report: { prune: Pruned[] } }).report;

    assertEquals(listed.prune, [
      {
        composeProject: gone,
        owner: 'leftover',
        folder: goneFolder,
        containers: [`${gone}-web-1`],
        networks: [`${gone}_default`],
        volumes: [],
        images: [],
      },
    ]);

    assertEquals(stack.containers.has(`${gone}-web-1`), true);

    // -f removes the containers and network; the volume stays without --volumes.
    const forced = await prune('-f');

    assertEquals(forced.code, 0, forced.stdout);
    assertEquals(
      (envelope(forced.stdout).result.data as { stacks: Pruned[] }).stacks,
      listed.prune,
    );

    assertEquals(
      [...stack.containers.keys()].sort(),
      [`${elsewhere}-web-1`, `${foreign}-web-1`, `${own}-web-1`].sort(),
    );

    assertEquals(`network:${gone}_default` in stack.objects, false);
    assertEquals(`volume:${gone}_records` in stack.objects, true);

    // What is left of `gone` (its volume, now with no container) and the older volume-only stack
    // have an unknown owner: without --volumes they are named, not listed; with it they go.
    const kept = await prune('--force');

    assertEquals(kept.code, 0, kept.stdout);
    assertEquals((envelope(kept.stdout).result.data as { stacks: Pruned[] }).stacks, []);

    assertEquals(
      (
        envelope(kept.stdout).result.data as {
          onlyVolumes: { composeProject: string; volumes: string[]; measured: null }[];
        }
      ).onlyVolumes,
      [
        { composeProject: leftover, volumes: [`${leftover}_records`], measured: null },
        { composeProject: gone, volumes: [`${gone}_records`], measured: null },
      ],
    );

    const keptHuman = await runAce({
      args: ['workspace', 'prune', '-f'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(
      keptHuman.stdout,
      [
        'Nothing to prune.',
        `Only volumes, kept: ${leftover} (${leftover}_records); use --volumes to remove them.`,
        `Only volumes, kept: ${gone} (${gone}_records); use --volumes to remove them.`,
        '',
      ].join('\n'),
    );

    const withVolumes = await prune('--force', '--volumes');

    assertEquals(withVolumes.code, 0, withVolumes.stdout);

    assertEquals(
      (envelope(withVolumes.stdout).result.data as { stacks: Pruned[] }).stacks,
      [leftover, gone].map((composeProject) => ({
        composeProject,
        owner: 'unknown' as const,
        folder: null,
        measured: null,
        containers: [],
        networks: [],
        volumes: [`${composeProject}_records`],
        keptVolumes: [],
        images: [],
      })),
    );

    assertEquals(
      Object.keys(stack.objects).sort(),
      [`volume:${elsewhere}_records`, `volume:${foreign}_records`, `volume:${own}_records`].sort(),
    );

    // Nothing left to prune is a success with an empty list.
    const empty = await prune('-f', '--volumes');

    assertEquals(empty.code, 0, empty.stdout);
    assertEquals((envelope(empty.stdout).result.data as { stacks: Pruned[] }).stacks, []);

    const human = await runAce({
      args: ['workspace', 'prune', '-f'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(human.stdout, 'Nothing to prune.\n');
  },
);

// Built images carry Compose's project label but no folder, so they go only with -a/--all, as
// `docker system prune -a` takes unused images: a rebuild brings them back, data does not.
Deno.test('workspace prune -a also removes the images of the stacks it prunes', async () => {
  const { base, project } = await createProject('prune-images');
  const own = await fixtureProjectName('prune-images');
  const gone = 'ace-shop-gone-aaaaaaaa';
  const leftover = 'ace-shop-feature-dddddddd';
  const foreign = 'ace-other-default-cccccccc';

  const stack = fakeStack({
    containers: [container(gone, join(base, 'shop-workspaces', 'gone')), container(own, project)],
    objects: {
      [`image:${gone}-web:latest`]: { [stackLabel]: gone },
      [`image:${gone}-worker:latest`]: { [stackLabel]: gone },
      [`image:${leftover}-web:latest`]: { [stackLabel]: leftover },
      [`image:${own}-web:latest`]: { [stackLabel]: own },
      [`image:${foreign}-web:latest`]: { [stackLabel]: foreign },
    },
  });

  const prune = (...args: string[]) =>
    runAce({ args: ['workspace', 'prune', ...args, '--json'], cwd: project, runner: stack.runner });

  // Without -a the listing carries no images, even for a stack that goes.
  const without = await prune();

  assertEquals(
    (envelope(without.stdout) as unknown as { report: { prune: Pruned[] } }).report.prune.map(
      ({ composeProject, images }) => [composeProject, images],
    ),
    [[gone, []]],
  );

  assertEquals(Object.keys(stack.objects).length, 5);

  // -a takes the images of the stack that goes and those of the image-only stack (no container,
  // owner unknown, listed apart); never this checkout's own or another project's.
  const all = await prune('-f', '-a');

  assertEquals(all.code, 0, all.stdout);

  assertEquals((envelope(all.stdout).result.data as { stacks: Pruned[] }).stacks, [
    {
      composeProject: gone,
      owner: 'leftover',
      folder: join(base, 'shop-workspaces', 'gone'),
      containers: [`${gone}-web-1`],
      networks: [],
      volumes: [],
      images: [`${gone}-web:latest`, `${gone}-worker:latest`],
    },
    {
      composeProject: leftover,
      owner: 'unknown',
      folder: null,
      measured: null,
      containers: [],
      networks: [],
      volumes: [],
      keptVolumes: [],
      images: [`${leftover}-web:latest`],
    },
  ]);

  assertEquals(
    Object.keys(stack.objects).sort(),
    [`image:${foreign}-web:latest`, `image:${own}-web:latest`].sort(),
  );

  const human = await runAce({
    args: ['workspace', 'prune', '--all', '-f'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(human.stdout, 'Nothing to prune.\n');

  const refused = await runAce({
    args: ['down', '-a', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(refused.code, 2, refused.stdout);
  assertEquals(envelope(refused.stdout).result.errors, [{ id: 'arguments_invalid' }]);
});

// A stack with no container, made by another clone or by this one: listed as unknown with what was
// measured; without --volumes its network goes, its volume stays and the output says so.
Deno.test('workspace prune says which volumes of a stack of unknown owner it kept', async () => {
  const { project } = await createProject('prune-unknown');
  const idle = 'ace-shop-idle-eeeeeeee';

  const stack = fakeStack({
    objects: {
      [`network:${idle}_default`]: { [stackLabel]: idle },
      [`volume:${idle}_records`]: { [stackLabel]: idle },
    },
    created: {
      [`network:${idle}_default`]: '2026-10-01T00:00:00Z',
      [`volume:${idle}_records`]: '2026-10-26T12:00:00Z',
    },
  });

  const { code, stdout } = await runAce({
    args: ['workspace', 'prune', '-f', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);

  assertEquals((envelope(stdout).result.data as { stacks: Pruned[] }).stacks, [
    {
      composeProject: idle,
      owner: 'unknown',
      folder: null,
      measured: '2026-10-26T12:00:00.000Z',
      containers: [],
      networks: [`${idle}_default`],
      volumes: [],
      keptVolumes: [`${idle}_records`],
      images: [],
    },
  ]);

  assertEquals(Object.keys(stack.objects), [`volume:${idle}_records`]);

  const again = await runAce({
    args: ['workspace', 'prune', '-f', '--volumes'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(again.stdout, `Removed ${idle}: volumes ${idle}_records\n`);
  assertEquals(Object.keys(stack.objects), []);
});

// What a person on a terminal sees: the question, then the answer. Docker is read once, whether or
// not -f was given, and a no is a no, not a missing terminal.
async function pruning(answer: string | null, ...flags: string[]) {
  const { base, project } = await createProject('prune-ask');
  const gone = 'ace-shop-gone-aaaaaaaa';

  const stack = fakeStack({
    containers: [container(gone, join(base, 'shop-workspaces', 'gone'))],
  });

  const runner: ProcessRunner = {
    run: (request: ProcessRequest) =>
      request.executable === '/bin/sh' && request.argv.at(-1)?.includes('read -r answer')
        ? Promise.resolve(outcome({ stdout: answer ?? '' }))
        : stack.runner.run(request),
  };

  const ran = await runAce({
    args: ['workspace', 'prune', ...flags],
    cwd: project,
    runner,
    inputIsTerminal: true,
  });

  const scans = stack.requests.filter(
    ({ argv }) => argv[0] === 'ps' && argv.includes(`label=${stackLabel}`),
  ).length;

  return { ...ran, stack, gone, scans, text: `${ran.stdout}${ran.stderr}` };
}

Deno.test(
  'workspace prune answered no on a terminal says it was declined and removes nothing',
  async () => {
    const { code, text, stack, gone, scans } = await pruning('n\n');

    assertEquals(code, 3, text);
    assertStringIncludes(text, 'confirmation_declined: You answered no, so nothing was removed.');
    assertEquals(text.includes('no terminal'), false);
    assertEquals(stack.containers.has(`${gone}-web-1`), true);
    assertEquals(scans, 1);
  },
);

Deno.test('workspace prune answered yes reads Docker once and removes what it listed', async () => {
  const { code, text, stack, gone, scans } = await pruning('y\n');

  assertEquals(code, 0, text);
  assertStringIncludes(text, 'Are you sure you want to continue? [y/N]: ');
  assertEquals(stack.containers.has(`${gone}-web-1`), false);
  assertEquals(scans, 1);
});

Deno.test('workspace prune -f reads Docker once and asks nothing', async () => {
  const { code, text, stack, gone, scans } = await pruning(null, '-f');

  assertEquals(code, 0, text);
  assertEquals(text.includes('Are you sure'), false);
  assertEquals(stack.containers.has(`${gone}-web-1`), false);
  assertEquals(scans, 1);
});
