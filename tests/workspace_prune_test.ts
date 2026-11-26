import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, envelope, fixtureProjectName, runAce } from './helpers/derived-project.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

type Pruned = {
  composeProject: string;
  folder: string | null;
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
// this checkout that is gone. A stack with no container has an unknown owner and is never taken.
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

    // What is left of `gone` (its volume) and the older volume-only stack have no container: their
    // owner is unknown, so --volumes does not take them.
    const withVolumes = await prune('--force', '--volumes');

    assertEquals(withVolumes.code, 0, withVolumes.stdout);
    assertEquals((envelope(withVolumes.stdout).result.data as { stacks: Pruned[] }).stacks, []);

    assertEquals(
      Object.keys(stack.objects).sort(),
      [
        `volume:${gone}_records`,
        `volume:${elsewhere}_records`,
        `volume:${foreign}_records`,
        `volume:${leftover}_records`,
        `volume:${own}_records`,
      ].sort(),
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

  // -a takes the images of the stack that goes, not those of an image-only stack (no container,
  // owner unknown), its own or another project's.
  const all = await prune('-f', '-a');

  assertEquals(all.code, 0, all.stdout);

  assertEquals((envelope(all.stdout).result.data as { stacks: Pruned[] }).stacks, [
    {
      composeProject: gone,
      folder: join(base, 'shop-workspaces', 'gone'),
      containers: [`${gone}-web-1`],
      networks: [],
      volumes: [],
      images: [`${gone}-web:latest`, `${gone}-worker:latest`],
    },
  ]);

  assertEquals(
    Object.keys(stack.objects).sort(),
    [
      `image:${foreign}-web:latest`,
      `image:${leftover}-web:latest`,
      `image:${own}-web:latest`,
    ].sort(),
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
