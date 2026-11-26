import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, envelope, runAce } from './helpers/derived-project.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

// Set to false once the ownership design is decided and built; until then these three describe
// what must hold and are skipped so the suite stays green.
const built = true;

const container = (project: string, folder: string) => ({
  name: `${project}-web-1`,
  project,
  service: 'web',
  status: 'running',
  hostPorts: {},
  labels: { [directoryLabel]: folder },
});

type Doctor = {
  project: {
    orphans: { composeProject: string }[];
    leftoverVolumes: { composeProject: string; deleteDataCommand: string }[];
  };
};

const doctorOf = async (cwd: string, runner: ReturnType<typeof fakeStack>['runner']) => {
  const { stdout } = await runAce({ args: ['doctor', '--json'], cwd, runner });

  return envelope(stdout).result.data as Doctor;
};

// 24: a stopped workspace of another checkout of the same project has only volumes. Nothing on
// them says whose they are, so no checkout may offer to delete them.
Deno.test({
  name: 'doctor from a second checkout lists no removal for the volumes of a stopped workspace elsewhere',
  ignore: !built,
  fn: async () => {
    const { project } = await createProject('owner-doctor');
    const elsewhere = 'ace-shop-feature-aaaaaaaa';

    const stack = fakeStack({
      objects: { [`volume:${elsewhere}_records`]: { [stackLabel]: elsewhere } },
    });

    const { project: report } = await doctorOf(project, stack.runner);

    assertEquals(report.leftoverVolumes, []);
    assertEquals(report.orphans, []);

    const human = await runAce({ args: ['doctor'], cwd: project, runner: stack.runner });

    assertEquals(human.stdout.includes('docker volume rm'), false, human.stdout);
  },
});

// 44: the same stack, through `workspace prune`. Decision: prune lists it as unknown, apart from
// the leftovers, and removes it only with the confirmation (before: it was never listed or taken).
Deno.test({
  name: 'workspace prune lists the stopped stack of another checkout as unknown and removes it only when confirmed',
  ignore: !built,
  fn: async () => {
    const { project } = await createProject('owner-prune');
    const elsewhere = 'ace-shop-feature-aaaaaaaa';

    const stack = fakeStack({
      objects: {
        [`volume:${elsewhere}_records`]: { [stackLabel]: elsewhere },
        [`network:${elsewhere}_default`]: { [stackLabel]: elsewhere },
      },
    });

    const unconfirmed = await runAce({
      args: ['workspace', 'prune', '--volumes', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(envelope(unconfirmed.stdout).result.errors, [{ id: 'confirmation_required' }]);

    assertEquals(
      Object.keys(stack.objects).sort(),
      [`network:${elsewhere}_default`, `volume:${elsewhere}_records`].sort(),
    );

    const { code, stdout } = await runAce({
      args: ['workspace', 'prune', '--volumes', '-f', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);

    assertEquals(
      (
        envelope(stdout).result.data as {
          stacks: { composeProject: string; owner: string; measured: string | null }[];
        }
      ).stacks.map(({ composeProject, owner, measured }) => [composeProject, owner, measured]),
      [[elsewhere, 'unknown', null]],
    );

    assertEquals(Object.keys(stack.objects), []);
  },
});

// 25: doctor and prune name the same stacks with containers, and `shop` never claims the stack of
// `shop-admin` (its folder `gone` under shop-admin-workspaces is not a workspace named admin-gone).
Deno.test({
  name: 'doctor and prune agree on a stack whose folder is gone, and shop never claims shop-admin',
  ignore: !built,
  fn: async () => {
    const { base, project } = await createProject('owner-agree');
    const mine = 'ace-shop-gone-12345678';
    const theirs = 'ace-shop-admin-gone-12345678';

    const stack = fakeStack({
      containers: [
        container(mine, join(base, 'shop-workspaces', 'gone')),
        container(theirs, join(base, 'shop-admin-workspaces', 'gone')),
      ],
    });

    const { project: report } = await doctorOf(project, stack.runner);

    assertEquals(
      report.orphans.map(({ composeProject }) => composeProject),
      [mine],
    );

    const { stdout } = await runAce({
      args: ['workspace', 'prune', '-f', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(
      (envelope(stdout).result.data as { stacks: { composeProject: string }[] }).stacks.map(
        ({ composeProject }) => composeProject,
      ),
      [mine],
    );

    assertEquals([...stack.containers.keys()], [`${theirs}-web-1`]);
  },
});
