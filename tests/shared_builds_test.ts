import { assert, assertEquals, assertNotEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { exitCode as exitCodeOf } from '@/cli/output.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import { createProcessRunner, type ProcessOutcome } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createImagesPrune } from '@/stacks/operations/images-prune.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import { createSharedBuilds } from '@/stacks/shared-builds.ts';
import { readHolders } from '@/tasks/slot-pool.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';
import { cleanTest } from './helpers/fixture-processes.ts';
import { runAce, testRoot } from './helpers/derived-project.ts';
import { fakeStack } from './helpers/fake-docker.ts';

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const git = createGit({ runner: createProcessRunner(), signal: new AbortController().signal });

async function sh(cwd: string, ...args: string[]): Promise<void> {
  const result = await new Deno.Command('git', {
    args,
    cwd,
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

// A repository with a Dockerfile and one source file, and a clone of it at another path: two copies
// of one project.
async function twoCopies(name: string): Promise<{ first: string; second: string }> {
  const base = join(testRoot, `shared-builds-${name}`);
  await Deno.remove(base, { recursive: true }).catch(() => {});
  const first = join(base, 'first');
  const second = join(base, 'second');
  await Deno.mkdir(first, { recursive: true });
  await Deno.writeTextFile(join(first, 'Dockerfile'), 'FROM scratch\nCOPY msg /msg\n');
  await Deno.writeTextFile(join(first, 'msg'), 'one\n');
  await Deno.writeTextFile(join(first, '.gitignore'), 'ignored.txt\n');
  await sh(first, 'init', '-q', '-b', 'main');
  await sh(first, 'add', '-A');
  await sh(first, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  await sh(base, 'clone', '-q', first, second);

  return { first, second };
}

const model = (root: string, extra: Record<string, unknown> = {}): ComposeModel =>
  ({
    services: { app: { build: { context: root, dockerfile: 'Dockerfile', ...extra } } },
    volumes: {},
    networks: {},
  }) as ComposeModel;

const contextOf = (root: string, workspace: string, buildCpus = 2): DerivedContext =>
  ({
    // A workspace's own folder is the project root Compose uses; projectRoot stays the primary's.
    project: { root },
    projectRoot: join(testRoot, 'primary-checkout'),
    manifest: { project: { id: 'shop' }, services: { app: { buildCpus } } },
    composeProject: `ace-shop-${workspace}-0000abcd`,
    workspaceName: workspace,
  }) as unknown as DerivedContext;

const done = (stdout = ''): ProcessOutcome => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
  stdout,
  stderr: '',
  truncated: false,
});

// Docker's images as tag -> image id, and the calls made; `docker info` reports 16 cpus.
function fakeImages(images = new Map<string, string>()) {
  const calls: string[][] = [];
  let built = 0;

  const docker = {
    command: (argv: string[]) => {
      calls.push(argv);

      if (argv[0] === 'info') {
        return Promise.resolve(succeed(done('{"cpus":16,"memoryBytes":17179869184}')));
      }

      if (argv[0] === 'image' && argv[1] === 'ls') {
        const repository = argv.at(-1) as string;

        const tags = [...images.keys()]
          .filter((tag) => tag.startsWith(`${repository}:`))
          .map((tag) => tag.slice(repository.length + 1));

        return Promise.resolve(succeed(done(tags.map((tag) => `${tag}\n`).join(''))));
      }

      if (argv[0] === 'image' && argv[1] === 'tag') {
        images.set(argv[3], images.get(argv[2]) as string);

        return Promise.resolve(succeed(done()));
      }

      if (argv[0] === 'image' && argv[1] === 'rm') {
        images.delete(argv.at(-1) as string);

        return Promise.resolve(succeed(done()));
      }

      return Promise.resolve(succeed({ ...done(), exitCode: 1 }));
    },
  } as unknown as Docker;

  // What `compose build` does: the service's image name points at a new image.
  const build = (composeProject: string) => (services: string[]) => {
    built += 1;
    services.forEach((service) =>
      images.set(`${composeProject}-${service}`, `sha256:built${built}`),
    );

    return Promise.resolve(succeed(undefined));
  };

  return { docker, images, calls, build, builds: () => built };
}

function sharedBuilds(docker: Docker, notices: string[] = []) {
  return createSharedBuilds({
    docker,
    git,
    slotsDir: () => join(testRoot, 'slots'),
    notice: (line) => notices.push(line),
  });
}

cleanTest('two copies of one commit hash the same, at any path', async () => {
  const { first, second } = await twoCopies('same');
  const builds = sharedBuilds(fakeImages().docker);

  const a = await builds.inputHash(contextOf(first, 'default'), model(first), 'app');
  const b = await builds.inputHash(contextOf(second, 'ws1'), model(second), 'app');

  assert(a);
  assertEquals(a, b);
});

cleanTest(
  'a changed, untracked or deleted file changes the hash; an ignored one does not',
  async () => {
    const { first, second } = await twoCopies('changes');
    const builds = sharedBuilds(fakeImages().docker);
    const hash = (root: string) => builds.inputHash(contextOf(root, 'x'), model(root), 'app');
    const original = await hash(second);

    await Deno.writeTextFile(join(first, 'ignored.txt'), 'anything');
    assertEquals(await hash(first), original);

    await Deno.writeTextFile(join(first, 'msg'), 'two\n');
    const changed = await hash(first);
    assertNotEquals(changed, original);

    await Deno.writeTextFile(join(first, 'msg'), 'one\n');
    assertEquals(await hash(first), original);

    await Deno.writeTextFile(join(first, 'new.txt'), 'new');
    assertNotEquals(await hash(first), original);
    await Deno.remove(join(first, 'new.txt'));

    await Deno.remove(join(first, 'msg'));
    assertNotEquals(await hash(first), original);
  },
);

cleanTest(
  'build settings count; a folder outside Git or with extra build folders is not shared',
  async () => {
    const { first } = await twoCopies('settings');
    const builds = sharedBuilds(fakeImages().docker);
    const context = contextOf(first, 'x');
    const plain = await builds.inputHash(context, model(first), 'app');

    assertNotEquals(
      await builds.inputHash(context, model(first, { args: { MODE: 'a' } }), 'app'),
      plain,
    );

    assertEquals(
      await builds.inputHash(context, model(first, { labels: { a: 'b' } }), 'app'),
      plain,
    );

    assertEquals(
      await builds.inputHash(context, model(first, { additional_contexts: { x: '/tmp' } }), 'app'),
      null,
    );

    const outside = join(testRoot, 'shared-builds-no-git');
    await Deno.mkdir(outside, { recursive: true });
    await Deno.writeTextFile(join(outside, 'Dockerfile'), 'FROM scratch\n');
    assertEquals(await builds.inputHash(contextOf(outside, 'x'), model(outside), 'app'), null);
  },
);

cleanTest(
  'the first copy builds and tags the build; another copy reuses it without building',
  async () => {
    const { first, second } = await twoCopies('reuse');
    const fake = fakeImages();
    const notices: string[] = [];
    const builds = sharedBuilds(fake.docker, notices);
    const one = contextOf(first, 'default');
    const two = contextOf(second, 'ws1');

    const built = await builds.prepare({
      context: one,
      model: model(first),
      services: ['app'],
      build: fake.build(one.composeProject),
    });

    assert(built.success);
    assertEquals(
      built.data.map(({ service, outcome }) => [service, outcome]),
      [['app', 'built']],
    );

    const hash = await builds.inputHash(one, model(first), 'app');
    const cacheTag = `ace-build-shop:${hash}-${built.data[0].seconds}s`;
    assertEquals(fake.images.get(cacheTag), 'sha256:built1');

    const reused = await builds.prepare({
      context: two,
      model: model(second),
      services: ['app'],
      build: fake.build(two.composeProject),
    });

    assert(reused.success);
    assertEquals(fake.builds(), 1);
    assertEquals(reused.data[0].outcome, 'reused');
    assertEquals(reused.data[0].savedSeconds, built.data[0].seconds);
    assertEquals(fake.images.get('ace-shop-ws1-0000abcd-app'), 'sha256:built1');
    assertStringIncludes(notices.join('\n'), 'reused the app image from an identical build');
  },
);

cleanTest(
  'a forced build builds anyway and replaces the cached tag of the same inputs',
  async () => {
    const { first } = await twoCopies('force');
    const fake = fakeImages();
    const builds = sharedBuilds(fake.docker);
    const context = contextOf(first, 'default');
    const hash = await builds.inputHash(context, model(first), 'app');
    fake.images.set(`ace-build-shop:${hash}-99s`, 'sha256:old');

    const forced = await builds.prepare({
      context,
      model: model(first),
      services: ['app'],
      build: fake.build(context.composeProject),
      force: true,
    });

    assert(forced.success);
    assertEquals(fake.builds(), 1);
    assertEquals(fake.images.has(`ace-build-shop:${hash}-99s`), false);
    assert(
      fake.calls.some((argv) => argv.join(' ') === `image rm --force ace-build-shop:${hash}-99s`),
    );
  },
);

cleanTest(
  'two identical builds at once build once; the second waits, says for whom, and reuses',
  async () => {
    const { first, second } = await twoCopies('concurrent');
    const fake = fakeImages();
    const notices: string[] = [];
    const builds = sharedBuilds(fake.docker, notices);
    const one = contextOf(first, 'default');
    const two = contextOf(second, 'ws1');
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();

    const slow = async (services: string[]) => {
      await finished;

      return fake.build(one.composeProject)(services);
    };

    const a = builds.prepare({ context: one, model: model(first), services: ['app'], build: slow });

    // The first holds the hash before the second asks for it.
    while (!fake.calls.some(([verb]) => verb === 'info')) {
      await pause(10);
    }

    const b = builds.prepare({
      context: two,
      model: model(second),
      services: ['app'],
      build: fake.build(two.composeProject),
    });

    while (!notices.some((line) => line.includes('waiting'))) {
      await pause(10);
    }

    finish();
    const [built, reused] = await Promise.all([a, b]);

    assert(built.success && reused.success);
    assertEquals(fake.builds(), 1);
    assertEquals(reused.data[0].outcome, 'reused');
    assertStringIncludes(
      notices.join('\n'),
      '[build] waiting for an identical build by ace-shop-default-0000abcd to finish',
    );
  },
);

cleanTest(
  "a build holds its service's buildCpus from the machine's pool while it runs",
  async () => {
    const { first } = await twoCopies('cpus');
    const fake = fakeImages();
    const builds = sharedBuilds(fake.docker);
    const context = contextOf(first, 'default', 3);
    let during: Awaited<ReturnType<typeof readHolders>> = [];

    const built = await builds.prepare({
      context,
      model: model(first),
      services: ['app'],
      build: async (services) => {
        during = await readHolders(join(testRoot, 'slots'));

        return fake.build(context.composeProject)(services);
      },
    });

    assert(built.success);
    assertEquals(
      during.map(({ cpus, owner }) => [cpus, owner?.task]),
      [[3, 'build app']],
    );

    assertEquals(await readHolders(join(testRoot, 'slots')), []);
  },
);

cleanTest(
  'images prune removes unused builds and keeps those in use or in the default workspace',
  async () => {
    const inspect: Record<string, string> = {
      'sha256:unused':
        'sha256:unused\t1048576\t["ace-build-shop:aaaa-5s","ace-shop-ws1-0000abcd-app:latest"]',
      'sha256:running': 'sha256:running\t2048\t["ace-build-shop:bbbb-5s"]',
      'sha256:default':
        'sha256:default\t2048\t["ace-build-shop:cccc-5s","ace-shop-default-0000abcd-app:latest"]',
    };

    const removed: string[] = [];

    const docker = {
      command: (argv: string[]) => {
        const line = argv.join(' ');

        if (line.startsWith('image ls')) {
          return Promise.resolve(succeed(done(Object.keys(inspect).join('\n'))));
        }

        if (line.startsWith('ps')) {
          return Promise.resolve(succeed(done('c1\n')));
        }

        if (line.startsWith('container inspect')) {
          return Promise.resolve(succeed(done('sha256:running\n')));
        }

        if (line.startsWith('image inspect')) {
          return Promise.resolve(
            succeed(
              done(
                argv
                  .slice(4)
                  .map((id) => inspect[id])
                  .join('\n'),
              ),
            ),
          );
        }

        if (line.startsWith('image rm')) {
          removed.push(argv[2]);

          return Promise.resolve(succeed(done()));
        }

        return Promise.resolve(succeed({ ...done(), exitCode: 1 }));
      },
    } as unknown as Docker;

    const trace: Trace = {
      invocationId: 'x',
      projectId: null,
      workspaceId: null,
      report: {},
      emit: () => {},
    };

    const pruned = await createImagesPrune({ docker, trace }).execute({
      projectId: 'shop',
      composeProject: 'ace-shop-default-0000abcd',
    });

    assertEquals(
      pruned.success
        ? succeed({
            removed: pruned.data.removed,
            freedBytes: pruned.data.freedBytes,
            kept: pruned.data.kept,
          })
        : pruned,
      succeed({
        removed: [
          {
            id: 'sha256:unused',
            tags: ['ace-build-shop:aaaa-5s', 'ace-shop-ws1-0000abcd-app:latest'],
            sizeBytes: 1048576,
          },
        ],
        freedBytes: 1048576,
        kept: 2,
      }),
    );

    assertEquals(removed, ['ace-build-shop:aaaa-5s', 'ace-shop-ws1-0000abcd-app:latest']);
  },
);

Deno.test('--build goes only with up, and images takes only prune without -w', async () => {
  const { runner } = fakeStack();

  const build = await runAce({ args: ['run', 'check', '--build'], cwd: testRoot, runner });
  assertEquals(build.code, exitCodeOf(fail('arguments_invalid')), build.stdout);
  assertStringIncludes(build.stdout, '--build only goes with up.');

  const action = await runAce({ args: ['images', 'list'], cwd: testRoot, runner });
  assertEquals(action.code, exitCodeOf(fail('arguments_invalid')), action.stdout);
  assertStringIncludes(action.stdout, 'Unknown images action list: use prune.');

  const workspace = await runAce({ args: ['images', 'prune', '-w', 'x'], cwd: testRoot, runner });
  assertEquals(workspace.code, exitCodeOf(fail('arguments_invalid')), workspace.stdout);
  assertStringIncludes(workspace.stdout, 'images prune takes no -w');
});
