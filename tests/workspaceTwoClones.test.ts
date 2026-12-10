import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { basename, join } from '@std/path';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import {
  composeText,
  createProject,
  envelope,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const directoryLabel = 'com.docker.compose.project.working_dir';

const exists = (path: string) =>
  Deno.stat(path).then(
    () => true,
    () => false,
  );

type Stack = ReturnType<typeof fakeStack>;

const run = (stack: Stack, cwd: string, args: string[], busy: number[] = []) =>
  runAce({ args: [...args, '--json'], cwd, runner: withRealGit(stack.runner), busy });

const ace = (cwd: string, ...args: string[]) => run(fakeStack(), cwd, args);

const errorsOf = (stdout: string) => envelope(stdout).result.errors;

async function names(cwd: string): Promise<string[]> {
  const listed = await ace(cwd, 'workspace', 'list');
  const data = envelope(listed.stdout).result.data as unknown as { name: string }[];

  return data.map(({ name }) => name);
}

async function create(project: string, name = 'feature'): Promise<void> {
  const created = await ace(project, 'workspace', 'create', name);

  assertEquals(created.code, 0, created.stdout);
}

// A committed project, `a`, and a clone of it beside it, `b`. `a` has the workspace `feature`.
async function twoClones(name: string, clone = 'shop-b') {
  const { base, project } = await createProject(`clones-${name}`);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText());
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');
  await git(base, 'clone', '-q', project, clone);
  await create(project);

  const shared = join(base, 'shop-workspaces');

  return { base, a: project, b: join(base, clone), shared, workspace: join(shared, 'feature') };
}

const refusal = (a: string, b: string, shared: string) => ({
  id: 'workspaces_folder_shared',
  checkout: a,
  folder: shared,
  suggested: `../${basename(b)}-workspaces`,
});

Deno.test("a clone neither lists nor acts on the other clone's workspaces", async () => {
  const { a, b, workspace } = await twoClones('acts');

  assertEquals(await names(b), ['default']);

  for (const command of [['status'], ['down'], ['run']]) {
    const answered = await ace(b, ...command, '-w', 'feature');

    assertEquals(errorsOf(answered.stdout), [{ id: 'workspace_not_found' }], command.join(' '));
  }

  const removed = await ace(b, 'workspace', 'remove', 'feature', '--yes', '--delete-data');

  assertEquals(errorsOf(removed.stdout), [{ id: 'workspace_not_found' }]);
  assertEquals(await exists(workspace), true);
  assertEquals(await names(a), ['default', 'feature']);
});

for (const command of [
  ['up', '-w', 'feature'],
  ['workspace', 'create', 'feature'],
]) {
  Deno.test(`${command.join(' ')} refuses the other clone's folder, writing nothing`, async () => {
    const { a, b, shared } = await twoClones(`refuses-${command[0]}`);
    const stack = fakeStack();

    const state = async () => [
      await git(b, 'branch', '--all'),
      await git(b, 'worktree', 'list'),
      await git(b, 'status', '--porcelain'),
    ];

    const before = await state();
    const refused = await run(stack, b, command);

    assertEquals(errorsOf(refused.stdout), [refusal(a, b, shared)]);
    assertEquals(await state(), before);
    assert(!stack.requests.some(({ argv }) => argv.includes('up')), 'nothing was started');
  });
}

Deno.test('so does a name the other clone still records after its folder was deleted', async () => {
  const { a, b, shared } = await twoClones('recorded');

  await create(a, 'gone');
  await Deno.remove(join(shared, 'gone'), { recursive: true });

  const refused = await ace(b, 'up', '-w', 'gone');

  assertEquals(errorsOf(refused.stdout), [refusal(a, b, shared)]);
  assertEquals(await exists(join(shared, 'gone')), false);
});

Deno.test('a folder workspace of another copy of the project is refused the same way', async () => {
  const { base, project } = await createProject('clones-folder');
  const b = join(base, 'shop-b');

  await Deno.mkdir(b);
  await Deno.copyFile(join(project, 'ace.yaml'), join(b, 'ace.yaml'));
  await Deno.copyFile(join(project, 'compose.yaml'), join(b, 'compose.yaml'));
  await create(project);

  assertEquals(await names(b), ['default']);

  const refused = await ace(b, 'up', '-w', 'feature');

  assertEquals(errorsOf(refused.stdout), [refusal(project, b, join(base, 'shop-workspaces'))]);

  // Their marker is theirs, not a bad one of this checkout's.
  const doctor = await ace(b, 'doctor');

  const { project: seen } = envelope(doctor.stdout).result.data as unknown as {
    project: { invalidMarkers: unknown[] };
  };

  assertEquals(seen.invalidMarkers, []);
});

// The stack of a workspace `a` deleted by hand: its container still says where it ran.
async function abandoned(name: string) {
  const clones = await twoClones(name);
  const { a, shared } = clones;

  await create(a, 'gone');

  const listed = await run(fakeStack(), a, ['status', '-w', 'gone']);
  const composeProject = await stackName(a, 'gone');

  assertEquals(listed.code, 0, listed.stdout);
  await Deno.remove(join(shared, 'gone'), { recursive: true });

  const stack = fakeStack({
    containers: [
      {
        name: `${composeProject}-web-1`,
        project: composeProject,
        service: 'web',
        status: 'running',
        hostPorts: {},
        labels: { [directoryLabel]: join(shared, 'gone') },
      },
    ],
    objects: {
      [`volume:${composeProject}_records`]: { 'com.docker.compose.project': composeProject },
      [`volume:${await stackName(a, 'default')}_records`]: {
        'com.docker.compose.project': await stackName(a, 'default'),
      },
    },
  });

  return { ...clones, stack, composeProject };
}

async function stackName(checkout: string, workspace: string): Promise<string> {
  const stack = fakeStack();
  const seen: string[] = [];
  const real = withRealGit(stack.runner);

  await runAce({
    args: ['up', '-w', workspace, '--json'],
    cwd: checkout,
    runner: {
      run: (request: ProcessRequest) => {
        const flag = request.argv.indexOf('--project-name');

        if (flag >= 0) {
          seen.push(request.argv[flag + 1]);
        }

        return real.run(request);
      },
    },
  });

  assert(seen.length, `no Compose ran for ${workspace}`);

  return seen[0];
}

Deno.test('prune and doctor of a clone leave the other clone its deleted workspace', async () => {
  const { b, stack } = await abandoned('prune');
  const pruned = await run(stack, b, ['workspace', 'prune', '--volumes', '-f']);

  assertEquals(pruned.code, 0, pruned.stdout);
  assertEquals(envelope(pruned.stdout).result.data, { stacks: [] });

  const doctor = await run(stack, b, ['doctor']);

  const { project } = envelope(doctor.stdout).result.data as unknown as {
    project: { orphans: unknown[]; ownerUnknown: unknown[] };
  };

  assertEquals([project.orphans, project.ownerUnknown], [[], []]);
});

Deno.test('the clone that made it still prunes that deleted workspace', async () => {
  const { a, stack, composeProject } = await abandoned('own-prune');
  const pruned = await run(stack, a, ['workspace', 'prune', '-f']);

  const data = envelope(pruned.stdout).result.data as unknown as {
    stacks: { composeProject: string }[];
  };

  assertEquals(
    data.stacks.map((entry) => entry.composeProject),
    [composeProject],
  );
});

Deno.test('doctor says when the workspaces folder holds another checkout', async () => {
  const { a, b, shared } = await twoClones('doctor');
  const doctor = await ace(b, 'doctor');

  const { project } = envelope(doctor.stdout).result.data as unknown as {
    project: { sharedWorkspaces?: unknown };
  };

  assertEquals(project.sharedWorkspaces, {
    folder: shared,
    checkouts: [a],
    suggested: '../shop-b-workspaces',
  });

  const human = await runAce({ args: ['doctor'], cwd: b, runner: withRealGit(fakeStack().runner) });

  assertStringIncludes(human.stdout, 'git config ace.workspacesRoot ../shop-b-workspaces');

  const own = await ace(a, 'doctor');

  assert(!own.stdout.includes('sharedWorkspaces'), own.stdout);
});

Deno.test('init says so too', async () => {
  // `_shop` gives the project id `shop`, and so the same workspaces folder.
  const { b } = await twoClones('init', '_shop');

  await Deno.remove(join(b, 'ace.yaml'));

  const init = await runAce({ args: ['init'], cwd: b, runner: withRealGit(fakeStack().runner) });

  assertEquals(init.code, 0, init.stdout);
  assertStringIncludes(init.stdout, 'git config ace.workspacesRoot ../_shop-workspaces');
});

// The second clone with a workspaces folder of its own, set in its Git config.
async function ownFolder(name: string) {
  const clones = await twoClones(name);
  const own = join(clones.base, 'shop-b-workspaces');

  await git(clones.b, 'config', 'ace.workspacesRoot', '../shop-b-workspaces');
  await create(clones.b);

  return { ...clones, own, theirs: join(own, 'feature') };
}

Deno.test("a clone's Git config gives it a workspaces folder of its own", async () => {
  const { a, b, theirs, base } = await ownFolder('own');

  assertEquals(await exists(join(theirs, '.git')), true);
  assertEquals(await names(a), ['default', 'feature']);
  assertEquals(await names(b), ['default', 'feature']);

  const inside = await ace(theirs, 'status');

  assertEquals(envelope(inside.stdout).workspace, 'feature');

  const doctor = await ace(b, 'doctor');

  assert(!doctor.stdout.includes('sharedWorkspaces'), doctor.stdout);

  // A renamed clone keeps it: the config goes with the repository.
  const renamed = join(base, 'store');

  await Deno.rename(b, renamed);

  assertEquals(errorsOf((await ace(theirs, 'status')).stdout), [{ id: 'workspace_link_broken' }]);
  assertEquals(await names(renamed), ['default', 'feature']);

  const removed = await ace(renamed, 'workspace', 'remove', 'feature', '--yes', '--delete-data');

  assertEquals(removed.code, 0, removed.stdout);
  assertEquals(await exists(theirs), false);
});

Deno.test('the two stacks of one workspace name share no Docker name and no port', async () => {
  const { a, b } = await ownFolder('names');
  const first = await stackName(a, 'feature');
  const second = await stackName(b, 'feature');

  // Containers, networks and volumes are all named after the Compose project.
  assert(first !== second, first);
  assert((await stackName(a, 'default')) !== (await stackName(b, 'default')));
  assert(!composeText.includes('container_name') && !composeText.includes('name:'));

  const stack = fakeStack();

  const url = async (cwd: string, busy: number[]) => {
    const up = await run(stack, cwd, ['up', '-w', 'feature'], busy);

    assertEquals(up.code, 0, up.stdout);

    const opened = await run(stack, cwd, ['open', '--print', '-w', 'feature'], busy);

    return (envelope(opened.stdout).result.data as unknown as { url: string }).url;
  };

  const mine = await url(a, []);
  const taken = Number(new URL(mine).port);
  const theirs = await url(b, [taken]);

  assert(Number(new URL(theirs).port) !== taken, `${mine} ${theirs}`);
});

// A snapshot of a checkout's default workspace, as a seed leaves it.
async function snapshotOf(checkout: string, workspace = 'default') {
  const stack = await stackName(checkout, workspace);

  return {
    name: `${stack}_records_seedbase`,
    object: { 'dev.ace.seed-role': 'base', 'dev.ace.seed-stack': stack },
  };
}

for (const [setup, folders] of [
  ['own', ownFolder],
  ['shared', twoClones],
] as const) {
  Deno.test(
    `with a ${setup} workspaces folder prune --volumes deletes only its own snapshot`,
    async () => {
      const { a, b } = await folders(`snapshots-${setup}`);
      const mine = await snapshotOf(b);
      const theirs = [await snapshotOf(a), await snapshotOf(a, 'feature')];

      // `a` is down and not in `b`'s sight when it has a folder of its own.
      const stack = fakeStack({
        objects: Object.fromEntries(
          [mine, ...theirs].map(({ name, object }) => [`volume:${name}`, object]),
        ),
      });

      const asked = await run(stack, b, ['workspace', 'prune', '--volumes']);

      const { report } = JSON.parse(asked.stdout) as { report: { pruneSnapshots?: string[] } };

      assertEquals(report.pruneSnapshots, [mine.name]);

      const pruned = await run(stack, b, ['workspace', 'prune', '--volumes', '-f']);
      const data = envelope(pruned.stdout).result.data as unknown as { snapshots: string[] };

      assertEquals(data.snapshots, [mine.name]);
      assertEquals(
        Object.keys(stack.objects).sort(),
        theirs.map(({ name }) => `volume:${name}`).sort(),
      );
    },
  );
}

Deno.test(
  'the label keeps another clone its snapshot, and lists one whose clone is gone',
  async () => {
    const { a, b } = await ownFolder('snapshots-labelled');
    // Both named after a stack of `b`, so only the label tells them apart.
    const { name, object } = await snapshotOf(b);
    const lost = `${name}-lost`;
    const gone = join(a, 'was-here');

    const stack = fakeStack({
      objects: {
        [`volume:${name}`]: { ...object, 'dev.ace.seed-checkout': a },
        [`volume:${lost}`]: { ...object, 'dev.ace.seed-checkout': gone },
      },
    });

    const line =
      `Seed snapshot of unknown owner, left alone: ${lost}, made by the checkout at ${gone}, ` +
      `where no checkout of this project is now. Delete it with: docker volume rm ${lost}`;

    for (const args of [['workspace', 'prune', '--volumes', '-f'], ['doctor']]) {
      const done = await runAce({ args, cwd: b, runner: withRealGit(stack.runner) });

      assertStringIncludes(done.stdout, line);
      assertEquals(done.stdout.includes(`${name},`), false);
    }

    assertEquals(
      stack.requests.filter(({ argv }) => argv[0] === 'volume' && argv[1] === 'rm'),
      [],
    );
  },
);
