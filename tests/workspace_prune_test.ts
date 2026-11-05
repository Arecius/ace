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
// "nothing uses" means a stack of this project whose folder is gone, or whose volumes or networks
// are all that is left of it.
Deno.test(
  'workspace prune removes the stacks whose folder is gone, volumes only on request',
  async () => {
    const { base, project } = await createProject('prune');
    const own = await fixtureProjectName('prune');
    const gone = 'ace-shop-default-aaaaaaaa';
    const elsewhere = 'ace-shop-default-bbbbbbbb';
    const leftover = 'ace-shop-feature-dddddddd';
    const foreign = 'ace-other-default-cccccccc';
    const goneFolder = join(base, 'deleted-copy');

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
    assertEquals(envelope(asked.stdout).result.errors, ['confirmation_required']);

    const listed = (envelope(asked.stdout) as unknown as { report: { prune: Pruned[] } }).report;

    assertEquals(listed.prune, [
      {
        composeProject: gone,
        folder: goneFolder,
        containers: [`${gone}-web-1`],
        networks: [`${gone}_default`],
        volumes: [],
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

    // --volumes also takes the volume-only leftovers: the one just left and the older one.
    const withVolumes = await prune('--force', '--volumes');

    assertEquals(withVolumes.code, 0, withVolumes.stdout);

    assertEquals((envelope(withVolumes.stdout).result.data as { stacks: Pruned[] }).stacks, [
      {
        composeProject: gone,
        folder: null,
        containers: [],
        networks: [],
        volumes: [`${gone}_records`],
      },
      {
        composeProject: leftover,
        folder: null,
        containers: [],
        networks: [],
        volumes: [`${leftover}_records`],
      },
    ]);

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
