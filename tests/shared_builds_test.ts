import { assert, assertEquals, assertNotEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { exitCode as exitCodeOf } from '@/cli/output.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import {
  createProcessRunner,
  hostEnvironment,
  type ProcessOutcome,
} from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createImagesPrune } from '@/stacks/operations/images-prune.ts';
import { createSharedBuilds } from '@/stacks/shared-builds.ts';
import { readHolders } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';
import { cleanTest } from './helpers/fixture-processes.ts';
import { runAce, testRoot } from './helpers/derived-project.ts';
import { fakeStack } from './helpers/fake-docker.ts';
import { resultOf } from './helpers/result.ts';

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
  await Deno.writeTextFile(join(first, '.dockerignore'), '.git\n');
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

    return Promise.resolve();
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

cleanTest('working tree content counts, including Git-ignored files', async () => {
  const { first, second } = await twoCopies('changes');
  const builds = sharedBuilds(fakeImages().docker);
  const hash = (root: string) => builds.inputHash(contextOf(root, 'x'), model(root), 'app');
  const original = await hash(second);

  await Deno.writeTextFile(join(first, 'ignored.txt'), 'anything');
  assertNotEquals(await hash(first), original);
  await Deno.remove(join(first, 'ignored.txt'));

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
});

cleanTest('resolved settings count; extra build folders are not shared', async () => {
  const { first } = await twoCopies('settings');
  const builds = sharedBuilds(fakeImages().docker);
  const context = contextOf(first, 'x');
  const plain = await builds.inputHash(context, model(first), 'app');

  assertNotEquals(
    await builds.inputHash(context, model(first, { args: { MODE: 'a' } }), 'app'),
    plain,
  );

  assertNotEquals(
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
  assert(await builds.inputHash(contextOf(outside, 'x'), model(outside), 'app'));
});

cleanTest(
  'the first copy builds and tags the build; another copy reuses it without building',
  async () => {
    const { first, second } = await twoCopies('reuse');
    const fake = fakeImages();
    const notices: string[] = [];
    const builds = sharedBuilds(fake.docker, notices);
    const one = contextOf(first, 'default');
    const two = contextOf(second, 'ws1');

    const built = await resultOf(() =>
      builds.prepare({
        context: one,
        model: model(first),
        services: ['app'],
        build: fake.build(one.composeProject),
      }),
    );

    assert(built.success);
    assertEquals(
      built.data.map(({ service, outcome }) => [service, outcome]),
      [['app', 'built']],
    );

    const hash = await builds.inputHash(one, model(first), 'app');
    const cacheTag = `ace-build-shop:${hash}-${built.data[0].seconds}s`;
    assertEquals(fake.images.get(cacheTag), 'sha256:built1');

    const reused = await resultOf(() =>
      builds.prepare({
        context: two,
        model: model(second),
        services: ['app'],
        build: fake.build(two.composeProject),
      }),
    );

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

    const forced = await resultOf(() =>
      builds.prepare({
        context,
        model: model(first),
        services: ['app'],
        build: fake.build(context.composeProject),
        force: true,
      }),
    );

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

    const a = resultOf(() =>
      builds.prepare({ context: one, model: model(first), services: ['app'], build: slow }),
    );

    // The first holds the hash before the second asks for it.
    while (!fake.calls.some(([verb]) => verb === 'info')) {
      await pause(10);
    }

    const b = resultOf(() =>
      builds.prepare({
        context: two,
        model: model(second),
        services: ['app'],
        build: fake.build(two.composeProject),
      }),
    );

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

    const built = await resultOf(() =>
      builds.prepare({
        context,
        model: model(first),
        services: ['app'],
        build: async (services) => {
          during = await readHolders(join(testRoot, 'slots'));

          return fake.build(context.composeProject)(services);
        },
      }),
    );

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

    const pruned = await resultOf(() =>
      createImagesPrune({ docker, trace }).execute({
        projectId: 'shop',
        composeProject: 'ace-shop-default-0000abcd',
      }),
    );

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

cleanTest(
  'committed context changes beyond the Git output tail build twice, the same head reuses',
  async () => {
    const { first } = await twoCopies('large-context');

    // git ls-files --stage exceeds the process runner's 64 KiB capture tail. The source sorts
    // before the retained tail, so changing only it used to leave the input key unchanged.
    await Deno.mkdir(join(first, 'z-padding'));

    for (let i = 0; i < 1400; i += 1) {
      await Deno.writeTextFile(
        join(first, 'z-padding', `source-${i.toString().padStart(4, '0')}`),
        'x',
      );
    }

    await sh(first, 'add', '-A');
    await sh(first, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'padding');
    const fake = fakeImages();
    const builds = sharedBuilds(fake.docker);
    const context = contextOf(first, 'default');

    const request = {
      context,
      model: model(first, { args: { COMMIT_STAMP: 'fixed' } }),
      services: ['app'],
      build: fake.build(context.composeProject),
    };

    assert((await resultOf(() => builds.prepare(request))).success);
    await Deno.writeTextFile(join(first, 'msg'), 'two\n');
    await sh(first, 'add', 'msg');
    await sh(first, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'source only');
    assert((await resultOf(() => builds.prepare(request))).success);
    assertEquals(fake.builds(), 2, 'different committed build inputs must build twice');
    const same = await resultOf(() => builds.prepare(request));
    assert(same.success);
    assertEquals(same.data[0].outcome, 'reused');
    assertEquals(fake.builds(), 2);
  },
);

cleanTest(
  'sibling and repository-root contexts hash their working files, not the service folder',
  async () => {
    const { first } = await twoCopies('outside-service');
    const service = join(first, 'service');
    await Deno.mkdir(service);
    const builds = sharedBuilds(fakeImages().docker);
    const context = contextOf(service, 'default');
    const sibling = model(service, { context: '..' });
    const hash = () => builds.inputHash(context, sibling, 'app');
    const original = await hash();
    assert(original);
    assertEquals(original, await builds.inputHash(context, model(first), 'app'));
    await Deno.writeTextFile(join(first, 'msg'), 'outside service\n');
    assertNotEquals(await hash(), original);
  },
);

cleanTest(
  'Docker ignore rules filter tracked and untracked files with ordered exceptions',
  async () => {
    const { first } = await twoCopies('dockerignore');
    await Deno.writeTextFile(
      join(first, '.dockerignore'),
      '\ufeff# comment\n.git\n /msg/ \n**/*.tmp\ncache\n!cache/keep\ncache/drop\n/ignored.txt\n',
    );

    await Deno.mkdir(join(first, 'cache'));
    await Deno.mkdir(join(first, 'nested'));
    await Deno.writeTextFile(join(first, 'cache', 'keep'), 'kept');
    const builds = sharedBuilds(fakeImages().docker);
    const hash = () => builds.inputHash(contextOf(first, 'default'), model(first), 'app');
    const original = await hash();
    assert(original);
    await Deno.writeTextFile(join(first, 'msg'), 'excluded tracked source');
    await Deno.writeTextFile(join(first, 'ignored.txt'), 'excluded ignored source');
    await Deno.writeTextFile(join(first, 'nested', 'one.tmp'), 'excluded wildcard');
    await Deno.writeTextFile(join(first, 'cache', 'drop'), 'excluded after exception');
    assertEquals(await hash(), original);
    await Deno.writeTextFile(join(first, 'cache', 'keep'), 'changed included exception');
    assertNotEquals(await hash(), original);
  },
);

cleanTest(
  'Dockerfile-specific ignore overrides root ignore, even for an external Dockerfile',
  async () => {
    const { first } = await twoCopies('dockerfile-ignore');
    const external = join(first, '..', 'external.Dockerfile');
    await Deno.writeTextFile(external, 'FROM scratch\nCOPY msg /msg\n');
    await Deno.writeTextFile(join(first, '.dockerignore'), '.git\nmsg\n');
    await Deno.writeTextFile(`${external}.dockerignore`, '.git\nignored.txt\n');
    const builds = sharedBuilds(fakeImages().docker);
    const context = contextOf(first, 'default');

    const hash = (dockerfile = '../external.Dockerfile') =>
      builds.inputHash(context, model(first, { dockerfile }), 'app');

    const original = await hash();
    assert(original);
    assertEquals(await hash(external), original);
    await Deno.writeTextFile(join(first, 'ignored.txt'), 'excluded');
    assertEquals(await hash(), original);
    await Deno.writeTextFile(join(first, 'msg'), 'included');
    assertNotEquals(await hash(), original);
    const changed = await hash();
    await Deno.writeTextFile(external, 'FROM scratch\nCOPY msg /another\n');
    assertNotEquals(await hash(), changed);
  },
);

cleanTest('inline Dockerfiles and resolved arguments change the key', async () => {
  const { first } = await twoCopies('inline-args');
  const builds = sharedBuilds(fakeImages().docker);
  const context = contextOf(first, 'default');

  const inline = (text: string, stamp: string) =>
    model(first, {
      dockerfile: undefined,
      dockerfile_inline: text,
      args: { STAMP: stamp },
    });

  const original = await builds.inputHash(context, inline('FROM scratch', 'fixed'), 'app');
  assert(original);
  assertNotEquals(await builds.inputHash(context, inline('FROM alpine', 'fixed'), 'app'), original);
  assertNotEquals(
    await builds.inputHash(context, inline('FROM scratch', 'changed'), 'app'),
    original,
  );

  assertEquals(
    await builds.inputHash(context, model(first, { args: { FROM_HOST: null } }), 'app'),
    null,
  );
});

cleanTest('symlinks hash link text without following targets, and file modes count', async () => {
  const { first } = await twoCopies('symlinks');
  const outside = join(first, '..', 'target');
  await Deno.writeTextFile(outside, 'outside');

  const link = async (target: string, path: string) => {
    const result = await new Deno.Command('/bin/ln', { args: ['-s', target, path] }).output();
    assert(result.success);
  };

  await link(outside, join(first, 'link'));
  await link('missing', join(first, 'dangling'));
  await link('.', join(first, 'loop'));
  const builds = sharedBuilds(fakeImages().docker);
  const hash = () => builds.inputHash(contextOf(first, 'default'), model(first), 'app');
  const original = await hash();
  assert(original);
  await Deno.writeTextFile(outside, 'changed outside');
  assertEquals(await hash(), original);
  await Deno.remove(join(first, 'link'));
  await link('msg', join(first, 'link'));
  assertNotEquals(await hash(), original);
  const linked = await hash();
  await Deno.chmod(join(first, 'msg'), 0o600);
  assertNotEquals(await hash(), linked);
  const mode = await hash();
  await Deno.mkdir(join(first, 'empty'));
  assertNotEquals(await hash(), mode);
});

cleanTest('unreadable inputs never reuse a previously cached image', async () => {
  const { first } = await twoCopies('unreadable');
  const fake = fakeImages();
  const builds = sharedBuilds(fake.docker);
  const context = contextOf(first, 'default');

  const request = {
    context,
    model: model(first),
    services: ['app'],
    build: fake.build(context.composeProject),
  };

  assert((await resultOf(() => builds.prepare(request))).success);
  await Deno.chmod(join(first, 'msg'), 0);

  try {
    for (let i = 0; i < 2; i += 1) {
      const result = await resultOf(() => builds.prepare(request));
      assert(result.success);
      assertEquals(result.data[0].outcome, 'unshared');
    }

    assertEquals(fake.builds(), 3);
  } finally {
    await Deno.chmod(join(first, 'msg'), 0o644);
  }
});

cleanTest(
  'Docker ignore character classes, escapes and root wildcards keep Docker semantics',
  async () => {
    const { first } = await twoCopies('ignore-patterns');
    await Deno.writeTextFile(
      join(first, '.dockerignore'),
      '.git\nfile[0-9]\n**suffix\n*.tmp\n\\!literal\n',
    );

    await Deno.mkdir(join(first, 'nested'));
    const builds = sharedBuilds(fakeImages().docker);
    const hash = () => builds.inputHash(contextOf(first, 'default'), model(first), 'app');
    const original = await hash();
    assert(original);
    await Deno.writeTextFile(join(first, 'file3'), 'excluded class');
    await Deno.writeTextFile(join(first, 'anysuffix'), 'excluded suffix');
    await Deno.writeTextFile(join(first, 'one.tmp'), 'excluded root wildcard');
    await Deno.writeTextFile(join(first, '!literal'), 'excluded escaped marker');
    assertEquals(await hash(), original);
    await Deno.writeTextFile(join(first, 'nested', 'one.tmp'), 'included: wildcards are rooted');
    assertNotEquals(await hash(), original);
  },
);

cleanTest('the working tree, not the staged blob or HEAD, determines context content', async () => {
  const { first } = await twoCopies('staged');
  const builds = sharedBuilds(fakeImages().docker);
  const hash = () => builds.inputHash(contextOf(first, 'default'), model(first), 'app');
  const original = await hash();
  await Deno.writeTextFile(join(first, 'msg'), 'staged');
  await sh(first, 'add', 'msg');
  await Deno.writeTextFile(join(first, 'msg'), 'one\n');
  assertEquals(await hash(), original);
});

cleanTest(
  'additional or remote contexts and invalid ignore rules always build unshared',
  async () => {
    const { first } = await twoCopies('unshared-inputs');
    const fake = fakeImages();
    const builds = sharedBuilds(fake.docker);
    const context = contextOf(first, 'default');

    for (const extra of [
      { additional_contexts: { data: first } },
      { additional_contexts: [`data=${first}`] },
      { context: 'https://example.invalid/context.git' },
    ]) {
      for (let i = 0; i < 2; i += 1) {
        const result = await resultOf(() =>
          builds.prepare({
            context,
            model: model(first, extra),
            services: ['app'],
            build: fake.build(context.composeProject),
          }),
        );

        assert(result.success);
        assertEquals(result.data[0].outcome, 'unshared');
      }
    }

    for (const pattern of ['!', '^source*', '\\n']) {
      await Deno.writeTextFile(join(first, '.dockerignore'), `.git\n${pattern}\n`);
      assertEquals(await builds.inputHash(context, model(first), 'app'), null);
    }

    assertEquals(fake.builds(), 6);
  },
);

cleanTest('ignore patterns match entire filenames, including a final newline', async () => {
  const { first } = await twoCopies('ignore-newline');
  await Deno.writeTextFile(join(first, '.dockerignore'), '.git\nignored\n');
  const builds = sharedBuilds(fakeImages().docker);
  const hash = () => builds.inputHash(contextOf(first, 'default'), model(first), 'app');
  const original = await hash();
  await Deno.writeTextFile(join(first, 'ignored\n'), 'Docker includes this file');
  assertNotEquals(await hash(), original);
});

cleanTest('service platform changes build identity and the same platform reuses', async () => {
  const { first } = await twoCopies('service-platform');
  const fake = fakeImages();
  const builds = sharedBuilds(fake.docker);
  const context = contextOf(first, 'default');

  const target = (platform: string) => {
    const selected = model(first);
    selected.services.app.platform = platform;

    return selected;
  };

  const amd64 = target('linux/amd64');
  const arm64 = target('linux/arm64');
  const amd64Hash = await builds.inputHash(context, amd64, 'app');
  const arm64Hash = await builds.inputHash(context, arm64, 'app');
  assert(amd64Hash && arm64Hash);
  assertNotEquals(amd64Hash, arm64Hash);

  for (const selected of [amd64, arm64, arm64]) {
    const result = await resultOf(() =>
      builds.prepare({
        context,
        model: selected,
        services: ['app'],
        build: fake.build(context.composeProject),
      }),
    );

    assert(result.success);
  }

  assertEquals(fake.builds(), 2);
});

cleanTest('an ambient platform not forwarded to Compose does not change the key', async () => {
  const { first } = await twoCopies('default-platform');
  const builds = sharedBuilds(fakeImages().docker);
  const context = contextOf(first, 'default');
  const inherited = model(first);
  const explicit = model(first);
  explicit.services.app.platform = 'linux/amd64';
  const previous = Deno.env.get('DOCKER_DEFAULT_PLATFORM');

  try {
    Deno.env.set('DOCKER_DEFAULT_PLATFORM', 'linux/amd64');
    const amd64 = await builds.inputHash(context, inherited, 'app');
    const fixed = await builds.inputHash(context, explicit, 'app');
    assert(amd64 && fixed);
    Deno.env.set('DOCKER_DEFAULT_PLATFORM', 'linux/arm64');
    assertEquals(hostEnvironment().DOCKER_DEFAULT_PLATFORM, undefined);
    assertEquals(await builds.inputHash(context, inherited, 'app'), amd64);
    assertEquals(await builds.inputHash(context, explicit, 'app'), fixed);
  } finally {
    if (previous === undefined) {
      Deno.env.delete('DOCKER_DEFAULT_PLATFORM');
    } else {
      Deno.env.set('DOCKER_DEFAULT_PLATFORM', previous);
    }
  }
});

cleanTest(
  'a build lock fits a socket path under a temp folder as long as macOS gives',
  async () => {
    const { first } = await twoCopies('socket-path');
    const fake = fakeImages();
    // A slots folder 49 bytes long, as macOS's own TMPDIR, plus `ace-slots-501`.
    const prefix = join(testRoot, 's');
    const slots = `${prefix}${'x'.repeat(Math.max(0, 63 - prefix.length))}`;

    const builds = createSharedBuilds({
      docker: fake.docker,
      git,
      slotsDir: () => slots,
      notice: () => {},
    });

    const context = contextOf(first, 'default');

    const built = await resultOf(() =>
      builds.prepare({
        context,
        model: model(first),
        services: ['app'],
        build: fake.build(context.composeProject),
      }),
    );

    assert(built.success);
    assertEquals(
      built.data.map(({ service, outcome }) => [service, outcome]),
      [['app', 'built']],
    );
  },
);
