import { assertEquals } from '@std/assert';
import { fail, Rejection } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createDocker, createDockerInspection } from '@/docker/lib/client.ts';
import type { Trace } from '@/core/trace.ts';
import { copyScript, firstEntryScript, listingScript, sizeScript } from '@/volumes/lib/scripts.ts';
import { Import } from '@/volumes/operations/import.ts';
import { ComposeSchema } from '@/docker/lib/composeModel.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';
import { createProject, runAce } from './helpers/derivedProject.ts';

const target = 'ace-cru-default-1234abcd';

type FakeVolume = { labels: Record<string, string>; files: string; sizeKb: number };

type FakeOptions = {
  volumes?: Record<string, Partial<FakeVolume>>;
  images?: string[];
  // Volume name -> containers that mount it.
  users?: Record<string, string[]>;
  freeKb?: number;
  corrupt?: boolean;
  // Volumes Docker refuses to delete.
  undeletable?: string[];
  noTools?: boolean;
};

const model = ComposeSchema.parse({
  services: {
    db: {
      image: 'postgres:16',
      volumes: [{ type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' }],
    },
    redis: {
      image: 'redis:7',
      volumes: [{ type: 'volume', source: 'redisdata', target: '/data' }],
    },
  },
  volumes: { pgdata: {}, redisdata: {}, shared: { external: true } },
  networks: {},
});

const done = (stdout = '', exitCode = 0) => ({
  stdout,
  stderr: '',
  exitCode,
  signal: null,
  timedOut: false,
  cancelled: false,
  truncated: false,
});

// Docker with volumes whose content is a text standing for their files: `cp -a` copies it, the
// listing script hashes it.
function fakeDocker(options: FakeOptions = {}) {
  const volumes = new Map<string, FakeVolume>(
    Object.entries(options.volumes ?? {}).map(([name, volume]) => [
      name,
      { labels: {}, files: '', sizeKb: 0, ...volume },
    ]),
  );

  const images = new Set(options.images ?? ['postgres:16', 'redis:7']);
  const calls: string[][] = [];

  function helper(argv: string[]) {
    const mounts = argv.flatMap((word, index) => (argv[index - 1] === '-v' ? [word] : []));
    const script = argv.at(-1) as string;

    const mounted = (path: string) =>
      mounts.find((mount) => mount.split(':')[1] === path)?.split(':')[0] as string;

    if (options.noTools) {
      return done('', 127);
    }

    if (script === sizeScript) {
      return done(`${volumes.get(mounted('/v'))?.sizeKb}\n${options.freeKb ?? 10_000_000}\n`);
    }

    if (script === firstEntryScript) {
      return done(volumes.get(mounted('/v'))?.files ? './PG_VERSION\n' : '');
    }

    if (script === copyScript) {
      const from = volumes.get(mounted('/from')) as FakeVolume;
      const to = volumes.get(mounted('/to')) as FakeVolume;

      to.files = options.corrupt ? `${from.files}-partial` : from.files;
      to.sizeKb = from.sizeKb;

      return done();
    }

    if (script === listingScript) {
      return done(`hash(${volumes.get(mounted('/v'))?.files})\n`);
    }

    return done('', 1);
  }

  const { signal } = new AbortController();
  const docker = createDocker({ signal, runner: { run: ({ argv }) => respond(argv) } });
  const inspection = createDockerInspection({ docker, signal });

  function respond(argv: string[]) {
    if (argv[0] === 'volume' && argv[1] === 'inspect') {
      const name = argv[4];
      const volume = volumes.get(name);

      const output = volume
        ? done(JSON.stringify([{ Name: name, Labels: volume.labels }]))
        : { ...done('', 1), stderr: 'No such volume' };

      return Promise.resolve(output);
    }

    if (argv[0] === 'volume' && argv[1] === 'ls' && argv[2] === '--quiet') {
      const [key, value] = argv[4].slice('label='.length).split('=');

      const names = [...volumes.entries()]
        .filter(([, volume]) => volume.labels[key] === value)
        .map(([name]) => name);

      return Promise.resolve(done(names.join('\n')));
    }

    calls.push(argv);

    if (argv[0] === 'ps') {
      const volume = argv.at(-1)?.replace('volume=', '') as string;

      return Promise.resolve(done((options.users?.[volume] ?? []).map((id) => `${id}\n`).join('')));
    }

    if (argv[0] === 'volume' && argv[1] === 'create') {
      const labels = Object.fromEntries(
        argv.flatMap((word, index) => (argv[index - 1] === '--label' ? [word.split('=')] : [])),
      );

      volumes.set(argv.at(-1) as string, { labels, files: '', sizeKb: 0 });

      return Promise.resolve(done(`${argv.at(-1)}\n`));
    }

    if (argv[0] === 'volume' && argv[1] === 'rm') {
      if (options.undeletable?.includes(argv.at(-1) as string)) {
        return Promise.resolve(done('', 1));
      }

      volumes.delete(argv.at(-1) as string);

      return Promise.resolve(done());
    }

    if (argv[0] === 'image' && argv[1] === 'inspect') {
      return Promise.resolve(images.has(argv.at(-1) as string) ? done('sha256:1\n') : done('', 1));
    }

    if (argv[0] === 'run') {
      return Promise.resolve(helper(argv));
    }

    return Promise.reject(new Rejection(['unexpected_call']));
  }

  return { docker, inspection, volumes, calls };
}

function trace(): Trace {
  return {
    invocationId: 'invocation-fixture',
    projectId: 'cru',
    workspaceId: null,
    report: {},
    emit: () => {},
    output: () => {},
  } as unknown as Trace;
}

const oldStack = {
  cru_pgdata: {
    labels: { 'com.docker.compose.project': 'cru', 'com.docker.compose.volume': 'pgdata' },
    files: 'restored-dump',
    sizeKb: 4000,
  },
  // Made before Compose labelled volumes: found by its name.
  cru_redisdata: { files: 'rdb', sizeKb: 1000 },
  cru_node_modules: {
    labels: { 'com.docker.compose.project': 'cru', 'com.docker.compose.volume': 'node_modules' },
    files: 'deps',
    sizeKb: 500,
  },
};

const request = { composeProject: target, from: 'cru', model, map: {}, move: false };

Deno.test('volume import copies each volume into a Compose-labelled workspace volume', async () => {
  const fake = fakeDocker({ volumes: oldStack });

  const result = await resultOf(() =>
    Import.execute({ docker: fake.docker, inspection: fake.inspection, ...request, apply: true }),
  );

  assertEquals(result.success, true);

  if (!result.success) {
    return;
  }

  assertEquals(result.data.copied, [`${target}_pgdata`, `${target}_redisdata`]);
  assertEquals(result.data.removed, []);
  assertEquals(result.data.unmatched, ['cru_node_modules']);
  assertEquals(result.data.neededKb, 5500);

  assertEquals(fake.volumes.get(`${target}_pgdata`), {
    labels: { 'com.docker.compose.project': target, 'com.docker.compose.volume': 'pgdata' },
    files: 'restored-dump',
    sizeKb: 4000,
  });

  assertEquals(fake.volumes.get(`${target}_redisdata`)?.files, 'rdb');
  assertEquals(fake.volumes.get('cru_pgdata')?.files, 'restored-dump');
  assertEquals(fake.volumes.get('cru_redisdata')?.files, 'rdb');
});

Deno.test('volume import --move deletes each source right after its copy checks out', async () => {
  const fake = fakeDocker({ volumes: oldStack });

  const result = await resultOf(() =>
    Import.execute({
      docker: fake.docker,
      inspection: fake.inspection,
      ...request,
      move: true,
      apply: true,
      confirmed: true,
    }),
  );

  assertEquals(result.success && result.data.removed, ['cru_pgdata', 'cru_redisdata']);
  assertEquals(result.success && result.data.neededKb, 4400);
  assertEquals(fake.volumes.has('cru_pgdata'), false);
  assertEquals(fake.volumes.get(`${target}_pgdata`)?.files, 'restored-dump');

  const order = fake.calls
    .filter((argv) => argv[0] === 'volume' || argv.at(-1) === copyScript)
    .map((argv) => (argv[0] === 'run' ? 'copy' : `${argv[1]} ${argv.at(-1)}`));

  assertEquals(order, [
    `create ${target}_pgdata`,
    'copy',
    'rm cru_pgdata',
    `create ${target}_redisdata`,
    'copy',
    'rm cru_redisdata',
  ]);
});

Deno.test('volume import refuses before copying anything', async () => {
  const cases: Array<[FakeOptions, string[]]> = [
    [{ volumes: oldStack, users: { cru_pgdata: ['old-db-1'] } }, ['volume_in_use']],
    [{ volumes: oldStack, users: { [`${target}_redisdata`]: ['new-redis-1'] } }, ['volume_in_use']],
    [
      { volumes: { ...oldStack, [`${target}_pgdata`]: { files: 'seed', sizeKb: 10 } } },
      ['volume_not_empty'],
    ],
    [{ volumes: oldStack, images: ['redis:7'] }, ['volume_copy_image_missing']],
    // 5500 KB needed without --move.
    [{ volumes: oldStack, freeKb: 5000 }, ['disk_space_insufficient']],
    [{ volumes: {} }, ['volume_source_missing']],
  ];

  for (const [options, errors] of cases) {
    const fake = fakeDocker(options);
    const traced = trace();

    const result = await attempt(traced, () =>
      Import.execute({ docker: fake.docker, inspection: fake.inspection, ...request, apply: true }),
    );

    assertEquals(result, fail(...errors));
    assertEquals(
      fake.calls.filter((argv) => argv[1] === 'create' || argv[1] === 'rm'),
      [],
    );

    assertEquals(
      (traced.report.volumes as { problems: { id: string }[] }).problems,
      errors.map((id) => ({ id })),
    );
  }

  // --move needs only the largest volume (4400 KB) free.
  const fake = fakeDocker({ volumes: oldStack, freeKb: 5000 });

  assertEquals(
    (
      await resultOf(() =>
        Import.execute({
          docker: fake.docker,
          inspection: fake.inspection,
          ...request,
          move: true,
          apply: true,
          confirmed: true,
        }),
      )
    ).success,
    true,
  );
});

Deno.test('an import that stopped halfway is finished by running it again', async () => {
  const imported = {
    labels: { 'com.docker.compose.project': target, 'com.docker.compose.volume': 'pgdata' },
    files: 'restored-dump',
    sizeKb: 4000,
  };

  const halfway = fakeDocker({ volumes: { ...oldStack, [`${target}_pgdata`]: imported } });

  const result = await resultOf(() =>
    Import.execute({
      docker: halfway.docker,
      inspection: halfway.inspection,
      ...request,
      apply: true,
    }),
  );

  assertEquals(result.success && result.data.problems, []);
  assertEquals(result.success && result.data.skipped, [`${target}_pgdata`]);
  assertEquals(result.success && result.data.copied, [`${target}_redisdata`]);
  assertEquals(result.success && result.data.neededKb, 1100);
  assertEquals(halfway.volumes.get(`${target}_pgdata`), imported);
  assertEquals(halfway.volumes.get(`${target}_redisdata`)?.files, 'rdb');
  assertEquals(
    halfway.calls.filter((argv) => argv[1] === 'create').map((argv) => argv.at(-1)),
    [`${target}_redisdata`],
  );

  // Run again with --move: a copy skipped as already imported was not verified by this run, so its source stays.
  const moving = fakeDocker({ volumes: { ...oldStack, [`${target}_pgdata`]: imported } });

  const moved = await resultOf(() =>
    Import.execute({
      docker: moving.docker,
      inspection: moving.inspection,
      ...request,
      move: true,
      apply: true,
      confirmed: true,
    }),
  );

  assertEquals(moved.success && moved.data.removed, ['cru_redisdata']);
  assertEquals(moved.success && moved.data.keptSources, ['cru_pgdata']);
  assertEquals(moving.volumes.has('cru_pgdata'), true);
  assertEquals(moving.volumes.has('cru_redisdata'), false);
  assertEquals(moving.volumes.get(`${target}_pgdata`), imported);
});

Deno.test('volume import --move says which sources it could not delete', async () => {
  const fake = fakeDocker({ volumes: oldStack, undeletable: ['cru_pgdata'] });

  const result = await resultOf(() =>
    Import.execute({
      docker: fake.docker,
      inspection: fake.inspection,
      ...request,
      move: true,
      apply: true,
      confirmed: true,
    }),
  );

  assertEquals(result.success && result.data.copied, [`${target}_pgdata`, `${target}_redisdata`]);
  assertEquals(result.success && result.data.removed, ['cru_redisdata']);
  assertEquals(result.success && result.data.notRemoved, ['cru_pgdata']);
  assertEquals(fake.volumes.get('cru_pgdata')?.files, 'restored-dump');
});

Deno.test('an empty workspace volume is replaced; a copy that differs is deleted', async () => {
  const empty = fakeDocker({ volumes: { ...oldStack, [`${target}_pgdata`]: {} } });

  assertEquals(
    (
      await resultOf(() =>
        Import.execute({
          docker: empty.docker,
          inspection: empty.inspection,
          ...request,
          apply: true,
        }),
      )
    ).success,
    true,
  );

  assertEquals(empty.volumes.get(`${target}_pgdata`)?.labels['com.docker.compose.project'], target);

  const corrupt = fakeDocker({ volumes: oldStack, corrupt: true });

  assertEquals(
    await resultOf(() =>
      Import.execute({
        docker: corrupt.docker,
        inspection: corrupt.inspection,
        ...request,
        move: true,
        apply: true,
        confirmed: true,
      }),
    ),
    fail('volume_copy_mismatch'),
  );

  assertEquals(corrupt.volumes.has(`${target}_pgdata`), false);
  assertEquals(corrupt.volumes.get('cru_pgdata')?.files, 'restored-dump');

  const bare = fakeDocker({ volumes: oldStack, noTools: true });

  assertEquals(
    await resultOf(() =>
      Import.execute({ docker: bare.docker, inspection: bare.inspection, ...request, apply: true }),
    ),
    fail('volume_copy_tool_missing'),
  );
});

Deno.test(
  'volume import maps renamed keys, plans without copying, and checks its input',
  async () => {
    const renamed = {
      cru_postgres_data: {
        labels: {
          'com.docker.compose.project': 'cru',
          'com.docker.compose.volume': 'postgres_data',
        },
        files: 'restored-dump',
        sizeKb: 4000,
      },
    };

    const fake = fakeDocker({ volumes: renamed });

    const planned = await resultOf(() =>
      Import.execute({
        docker: fake.docker,
        inspection: fake.inspection,
        ...request,
        map: { postgres_data: 'pgdata' },
        apply: false,
      }),
    );

    assertEquals(
      planned.success &&
        planned.data.volumes.map(({ key, source, problem }) => [key, source, problem]),
      [
        ['pgdata', 'cru_postgres_data', null],
        ['redisdata', null, { id: 'volume_source_missing' }],
      ],
    );

    assertEquals(planned.success && planned.data.applied, false);
    assertEquals(
      fake.calls.filter((argv) => argv[1] === 'create' || argv.at(-1) === copyScript),
      [],
    );

    const copied = await resultOf(() =>
      Import.execute({
        docker: fake.docker,
        inspection: fake.inspection,
        ...request,
        map: { postgres_data: 'pgdata' },
        apply: true,
      }),
    );

    assertEquals(copied.success && copied.data.copied, [`${target}_pgdata`]);

    assertEquals(
      await resultOf(() =>
        Import.execute({
          docker: fake.docker,
          inspection: fake.inspection,
          ...request,
          from: target,
          apply: false,
        }),
      ),
      fail('volume_source_invalid'),
    );

    assertEquals(
      await resultOf(() =>
        Import.execute({
          docker: fake.docker,
          inspection: fake.inspection,
          ...request,
          map: { postgres_data: 'ghost' },
          apply: false,
        }),
      ),
      fail('volume_key_unknown'),
    );
  },
);

Deno.test('volume import arguments are checked before Docker is asked', async () => {
  const { project } = await createProject('volume-import-arguments');
  const stack = fakeStack();

  const refusals: Array<[string[], string]> = [
    [['volume', 'import'], 'volume import needs --from <compose project of the old stack>.'],
    [['volume', 'export'], 'Unknown volume action export: use import.'],
    [['volume'], 'The volume action is missing: use import.'],
    [['up', '--move'], '--from, --map and --move only go with volume import.'],
    [
      ['volume', 'import', '--from', 'cru', '--map', 'a'],
      '--map needs old=new volume keys, not a.',
    ],
    [['status', '--dry-run'], '--dry-run only goes with images prune and volume import.'],
  ];

  for (const [args, problem] of refusals) {
    const refused = await runAce({ args: [...args, '--json'], cwd: project, runner: stack.runner });
    const report = JSON.parse(refused.stdout).report as { arguments: { problem: string } };

    assertEquals(refused.code, 2);
    assertEquals(report.arguments.problem, problem);
  }

  assertEquals(
    stack.requests.filter((r) => r.argv[0] === 'compose' || r.argv[0] === 'run'),
    [],
  );
});
