import { assertEquals } from '@std/assert';
import type { Notice } from '@/core/notice.ts';
import { Rejection } from '@/core/operation.ts';
import { createDocker } from '@/docker/lib/client.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import {
  copyScript,
  listingScript,
  reflinkProbeScript,
  reflinkScript,
  sizeScript,
} from '@/volumes/lib/scripts.ts';
import { Seed } from '@/volumes/operations/seed.ts';
import { Release } from '@/volumes/operations/release.ts';
import { join } from '@std/path';
import { ComposeSchema } from '@/docker/lib/composeModel.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';
import { createProject, envelope, manifestText, runAce } from './helpers/derivedProject.ts';

const workspace = 'ace-cru-feature-2222bbbb';
const source = 'ace-cru-default-1111aaaa';

type FakeVolume = {
  labels: Record<string, string>;
  files: string;
  sizeKb: number;
  // The --opt values of an overlay volume.
  options?: string[];
};

type Holder = { id: string; state: string; oneoff?: boolean };

type FakeOptions = {
  volumes?: Record<string, Partial<FakeVolume>>;
  // Volume name -> containers that mount it.
  holders?: Record<string, Holder[]>;
  reflink?: boolean;
  freeKb?: number;
  failStart?: boolean;
  // Whether Docker here mounts overlay volumes.
  overlay?: boolean;
};

const model = ComposeSchema.parse({
  services: {
    db: {
      image: 'postgres:18',
      volumes: [{ type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' }],
    },
    cache: {
      image: 'redis:7',
      volumes: [{ type: 'volume', source: 'cachedata', target: '/data' }],
    },
  },
  volumes: {
    pgdata: { name: `${workspace}_pgdata` },
    cachedata: { name: `${workspace}_cachedata` },
  },
  networks: {},
});

function manifest(seed: string | undefined = 'default') {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'cru' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['db'] },
    resources: { volumes: { pgdata: seed ? { seed } : {}, cachedata: {} } },
  });
}

// The script that readies an overlay's upper volume.
const upperScript =
  'mkdir -p /u/upper /u/work && chown "$(stat -c %u:%g /b)" /u/upper && ' +
  'chmod "$(stat -c %a /b)" /u/upper';

const done = (stdout = '', exitCode = 0) => ({
  stdout,
  stderr: '',
  exitCode,
  signal: null,
  timedOut: false,
  cancelled: false,
  truncated: false,
});

// Docker whose volumes hold a text standing for their files: `cp` copies it, the listing hashes it,
// and a reflink probe succeeds only when the options say the filesystem has reflinks.
function fakeDocker(options: FakeOptions = {}) {
  const volumes = new Map<string, FakeVolume>(
    Object.entries(options.volumes ?? {}).map(([name, volume]) => [
      name,
      { labels: {}, files: '', sizeKb: 0, ...volume },
    ]),
  );

  const holders = structuredClone(options.holders ?? {});
  const calls: string[][] = [];

  function helper(argv: string[]) {
    const mounts = argv.flatMap((word, index) => (argv[index - 1] === '-v' ? [word] : []));
    const script = argv.at(-1) as string;

    const mounted = (path: string) =>
      mounts.find((mount) => mount.split(':')[1] === path)?.split(':')[0] as string;

    if (script === reflinkProbeScript) {
      if (!volumes.get(mounted('/from'))?.files) {
        return done('empty\n');
      }

      return options.reflink ? done('reflink\n') : done('', 75);
    }

    if (script === sizeScript) {
      return done(`${volumes.get(mounted('/v'))?.sizeKb}\n${options.freeKb ?? 10_000_000}\n`);
    }

    if (script === copyScript || script === reflinkScript) {
      const from = volumes.get(mounted('/from')) as FakeVolume;
      const to = volumes.get(mounted('/to')) as FakeVolume;

      to.files = from.files;
      to.sizeKb = from.sizeKb;

      return done();
    }

    if (script === listingScript) {
      return done(`hash(${volumes.get(mounted('/v'))?.files})\n`);
    }

    // The upper volume's folders, and mounting an overlay volume.
    if (script.startsWith('mkdir -p /u/upper /u/work')) {
      return done();
    }

    if (script === 'true') {
      return options.overlay ? done() : done('', 125);
    }

    return done('', 1);
  }

  function setState(ids: string[], state: string) {
    for (const list of Object.values(holders)) {
      for (const holder of list) {
        if (ids.includes(holder.id)) {
          holder.state = state;
        }
      }
    }
  }

  const { signal } = new AbortController();
  const docker = createDocker({ signal, runner: { run: ({ argv }) => respond(argv) } });

  function respond(argv: string[]) {
    if (argv[0] === 'volume' && argv[1] === 'inspect' && argv[3] !== '{{.Mountpoint}}') {
      const name = argv[4];
      const volume = volumes.get(name);

      const output = volume
        ? done(JSON.stringify([{ Name: name, Labels: volume.labels }]))
        : { ...done('', 1), stderr: 'No such volume' };

      return Promise.resolve(output);
    }

    calls.push(argv);

    if (argv[0] === 'ps') {
      const volume = argv[argv.indexOf('--filter') + 1].replace('volume=', '');

      return Promise.resolve(
        done(
          (holders[volume] ?? [])
            .map((h) => `${h.id}\t${h.state}\t${h.oneoff ? 'True' : 'False'}\n`)
            .join(''),
        ),
      );
    }

    if (argv[0] === 'stop') {
      setState(argv.slice(1), 'exited');

      return Promise.resolve(done());
    }

    if (argv[0] === 'start') {
      if (options.failStart) {
        return Promise.resolve(done('', 1));
      }

      setState(argv.slice(1), 'running');

      return Promise.resolve(done());
    }

    if (argv[0] === 'volume' && argv[1] === 'create') {
      const labels = Object.fromEntries(
        argv.flatMap((word, index) => (argv[index - 1] === '--label' ? [word.split('=')] : [])),
      );

      const opts = argv.flatMap((word, index) => (argv[index - 1] === '--opt' ? [word] : []));

      const lower = /lowerdir=\/var\/lib\/docker\/volumes\/([^/]+)\/_data/.exec(
        opts.join(' '),
      )?.[1];

      // An overlay shows its base's files.
      volumes.set(argv.at(-1) as string, {
        labels,
        files: lower ? (volumes.get(lower)?.files ?? '') : '',
        sizeKb: 0,
        ...(opts.length ? { options: opts } : {}),
      });

      return Promise.resolve(done(`${argv.at(-1)}\n`));
    }

    if (argv[0] === 'volume' && argv[1] === 'inspect') {
      return Promise.resolve(done(`/var/lib/docker/volumes/${argv.at(-1)}/_data\n`));
    }

    if (argv[0] === 'volume' && argv[1] === 'ls') {
      return Promise.resolve(
        done(
          [...volumes.entries()]
            .filter(([, volume]) => volume.labels['dev.ace.seed-role'])
            .map(([name, { labels }]) =>
              [
                name,
                labels['dev.ace.seed-role'],
                labels['dev.ace.seed-base'] ?? '',
                labels['dev.ace.seed-stack'] ?? '',
                labels['com.docker.compose.project'] ?? '',
              ].join('\t'),
            )
            .map((line) => `${line}\n`)
            .join(''),
        ),
      );
    }

    if (argv[0] === 'volume' && argv[1] === 'rm') {
      volumes.delete(argv.at(-1) as string);

      return Promise.resolve(done());
    }

    if (argv[0] === 'image' && argv[1] === 'inspect') {
      return Promise.resolve(done('sha256:1\n'));
    }

    if (argv[0] === 'run') {
      return Promise.resolve(helper(argv));
    }

    return Promise.reject(new Rejection(['unexpected_call']));
  }

  return { docker, volumes, holders, calls };
}

const defaultStack = {
  [`${source}_pgdata`]: { files: 'restored-dump', sizeKb: 4000 },
  [`${source}_cachedata`]: { files: 'rdb', sizeKb: 10 },
};

const runningDb = { [`${source}_pgdata`]: [{ id: 'db-1', state: 'running' }] };

function request(overrides: Record<string, unknown> = {}) {
  return {
    composeProject: workspace,
    workspaceName: 'feature',
    manifest: manifest(),
    model,
    sources: { default: source },
    confirmCopy: false,
    ...overrides,
  };
}

// The docker commands, without the helper's mounts and script, in order.
function verbs(calls: string[][]): string[] {
  return calls.map((argv) =>
    argv[0] === 'run'
      ? `run ${argv.at(-1)}`
      : argv.slice(0, ['volume', 'image'].includes(argv[0]) ? 2 : 1).join(' '),
  );
}

// Every stack is this checkout's here.
const allOwn = (snapshots: { name: string }[]) =>
  Promise.resolve({ own: new Set(snapshots.map(({ name }) => name)), gone: new Set<string>() });

Deno.test('a reflink seed pauses the running source service only for the clone', async () => {
  const fake = fakeDocker({ volumes: defaultStack, holders: runningDb, reflink: true });
  const notices: Notice[] = [];

  const result = await resultOf(() =>
    Seed.execute({ docker: fake.docker, notice: (notice) => notices.push(notice), ...request() }),
  );

  assertEquals(result.success, true);

  if (!result.success) {
    return;
  }

  // Only pgdata has a seed; cachedata starts empty, as before.
  assertEquals(result.data, [
    {
      key: 'pgdata',
      target: `${workspace}_pgdata`,
      from: 'default',
      source: `${source}_pgdata`,
      strategy: 'reflink',
      paused: ['db-1'],
    },
  ]);

  assertEquals(fake.volumes.get(`${workspace}_pgdata`), {
    labels: {
      'com.docker.compose.project': workspace,
      'com.docker.compose.volume': 'pgdata',
    },
    files: 'restored-dump',
    sizeKb: 4000,
  });

  // The probe runs in a scratch volume that is removed, while the service still runs; the
  // service is stopped just around the clone and its check.
  assertEquals(verbs(fake.calls), [
    'image inspect',
    'ps',
    'volume create',
    `run ${reflinkProbeScript}`,
    'volume rm',
    'stop',
    'volume create',
    `run ${reflinkScript}`,
    `run ${listingScript}`,
    `run ${listingScript}`,
    'start',
  ]);

  assertEquals(fake.volumes.has(`${workspace}_seedprobe`), false);
  assertEquals(fake.holders[`${source}_pgdata`], [{ id: 'db-1', state: 'running' }]);
  assertEquals(fake.volumes.get(`${source}_pgdata`)?.files, 'restored-dump');

  // This Docker names no service, so the container's id stands for it.
  const stopped = { key: 'pgdata', from: 'default', services: ['db-1'] };

  assertEquals(notices, [
    { id: 'volume_seeding', key: 'pgdata', from: 'default', strategy: 'reflink' },
    { id: 'volume_source_stopping', ...stopped },
    { id: 'volume_source_started', ...stopped },
  ]);
});

Deno.test('without reflinks a full copy asks before stopping a running source', async () => {
  const fake = fakeDocker({ volumes: defaultStack, holders: runningDb });

  const refused = await resultOf(() => Seed.execute({ docker: fake.docker, ...request() }));

  assertEquals(refused.success, false);
  assertEquals(refused.success ? [] : refused.errors, [
    { id: 'volume_seed_confirmation_required' },
  ]);

  assertEquals(fake.volumes.has(`${workspace}_pgdata`), false);
  assertEquals(
    fake.calls.filter((argv) => argv[0] === 'stop'),
    [],
  );

  const confirmed = await resultOf(() =>
    Seed.execute({ docker: fake.docker, ...request({ confirmCopy: true }) }),
  );

  assertEquals(confirmed.success && confirmed.data[0].strategy, 'copy');
  assertEquals(fake.volumes.get(`${workspace}_pgdata`)?.files, 'restored-dump');
  assertEquals(fake.holders[`${source}_pgdata`], [{ id: 'db-1', state: 'running' }]);

  assertEquals(
    fake.calls.filter((argv) => argv[0] === 'run').map((argv) => argv.at(-1)),
    [
      // Twice (asked, then confirmed): no reflink, then no overlay mount, so a full copy.
      ...[reflinkProbeScript, upperScript, 'true'],
      ...[reflinkProbeScript, upperScript, 'true'],
      sizeScript,
      copyScript,
      listingScript,
      listingScript,
    ],
  );
});

Deno.test('a stopped source needs no question, and a forced copy skips the probe', async () => {
  const fake = fakeDocker({
    volumes: defaultStack,
    holders: { [`${source}_pgdata`]: [{ id: 'db-1', state: 'exited' }] },
    reflink: true,
  });

  const result = await resultOf(() =>
    Seed.execute({ docker: fake.docker, ...request({ strategy: 'copy' }) }),
  );

  assertEquals(result.success && result.data[0], {
    key: 'pgdata',
    target: `${workspace}_pgdata`,
    from: 'default',
    source: `${source}_pgdata`,
    strategy: 'copy',
    paused: [],
  });

  assertEquals(
    fake.calls.filter((argv) => ['run', 'stop', 'start'].includes(argv[0])).map((a) => a.at(-1)),
    [sizeScript, copyScript, listingScript, listingScript],
  );
});

Deno.test('seeding leaves a volume the workspace has and copies nothing it cannot', async () => {
  // The workspace already has its volume: nothing is touched.
  const present = fakeDocker({
    volumes: { ...defaultStack, [`${workspace}_pgdata`]: { files: 'own-data' } },
    reflink: true,
  });

  const kept = await resultOf(() => Seed.execute({ docker: present.docker, ...request() }));

  assertEquals(kept.success && kept.data, []);
  assertEquals(present.calls, []);
  assertEquals(present.volumes.get(`${workspace}_pgdata`)?.files, 'own-data');

  // The source workspace does not exist, or has no such volume: the volume starts empty.
  for (const [sources, volumes, reason] of [
    [{}, defaultStack, 'no_workspace'],
    [{ default: source }, {}, 'no_volume'],
  ] as const) {
    const fake = fakeDocker({ volumes });
    const notices: Notice[] = [];

    const result = await resultOf(() =>
      Seed.execute({
        docker: fake.docker,
        notice: (entry) => notices.push(entry),
        ...request({ sources }),
      }),
    );

    assertEquals(result.success && result.data.map((v) => [v.source, v.strategy]), [[null, null]]);
    assertEquals(notices, [{ id: 'volume_starts_empty', reason, key: 'pgdata', from: 'default' }]);

    assertEquals(fake.volumes.has(`${workspace}_pgdata`), false);
  }

  // The source workspace never seeds from itself.
  const own = fakeDocker({ volumes: defaultStack, reflink: true });

  const itself = await resultOf(() =>
    Seed.execute({
      docker: own.docker,
      ...request({ composeProject: source, workspaceName: 'default' }),
    }),
  );

  assertEquals(itself.success && itself.data, []);
  assertEquals(own.calls, []);
});

Deno.test(
  'seeding refuses a busy source, a missing reflink it was told to use, and a full disk',
  async () => {
    const cases: Array<[FakeOptions, Record<string, unknown>, string]> = [
      [
        { holders: { [`${source}_pgdata`]: [{ id: 'task-1', state: 'running', oneoff: true }] } },
        {},
        'volume_in_use',
      ],
      [{ reflink: false }, { strategy: 'reflink' }, 'volume_reflink_unavailable'],
      [{ freeKb: 4000 }, {}, 'disk_space_insufficient'],
    ];

    for (const [options, overrides, error] of cases) {
      const fake = fakeDocker({ volumes: defaultStack, ...options });

      const result = await resultOf(() =>
        Seed.execute({ docker: fake.docker, ...request(overrides) }),
      );

      assertEquals(result.success ? [] : result.errors, [{ id: error }]);
      assertEquals(fake.volumes.has(`${workspace}_pgdata`), false);
      assertEquals(
        fake.calls.filter((argv) => argv[0] === 'stop'),
        [],
      );
    }

    // The copy is made, but the source's service does not come back: the user must hear it.
    const stuck = fakeDocker({
      volumes: defaultStack,
      holders: runningDb,
      reflink: true,
      failStart: true,
    });

    const result = await resultOf(() => Seed.execute({ docker: stuck.docker, ...request() }));

    assertEquals(result.success ? [] : result.errors, [
      { id: 'volume_seed_source_restart_failed' },
    ]);

    assertEquals(stuck.volumes.get(`${workspace}_pgdata`)?.files, 'restored-dump');
  },
);

Deno.test('seed only goes on a workspace volume, and --seed-strategy only with up', async () => {
  const { project } = await createProject('seed-rules');

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText().replace(
      'records: { scope: workspace,',
      'records: { seed: default, scope: external,',
    ),
  );

  const stack = fakeStack();

  const invalid = await runAce({ args: ['status', '--json'], cwd: project, runner: stack.runner });

  assertEquals(invalid.code, 2);
  assertEquals(envelope(invalid.stdout).result.errors, [{ id: 'volume_seed_invalid' }]);

  const refused = await runAce({
    args: ['logs', '--seed-strategy', 'copy', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const report = JSON.parse(refused.stdout).report as { arguments: { problem: string } };

  assertEquals(refused.code, 2);
  assertEquals(report.arguments.problem, '--seed-strategy only goes with up.');
});

Deno.test('without reflinks an overlay over one snapshot seeds every workspace', async () => {
  const fake = fakeDocker({
    volumes: defaultStack,
    holders: { [`${source}_pgdata`]: [{ id: 'db-1', state: 'exited' }] },
    overlay: true,
  });

  const notices: Notice[] = [];

  const first = await resultOf(() =>
    Seed.execute({ docker: fake.docker, notice: (notice) => notices.push(notice), ...request() }),
  );

  assertEquals(first.success && first.data[0].strategy, 'overlay');

  const base = `${source}_pgdata_seedbase`;
  const upper = `${workspace}_pgdata_seedupper`;

  assertEquals(fake.volumes.get(base), {
    labels: {
      'dev.ace.seed-role': 'base',
      'dev.ace.seed-key': 'pgdata',
      'dev.ace.seed-stack': source,
    },
    files: 'restored-dump',
    sizeKb: 4000,
  });

  assertEquals(fake.volumes.get(upper)?.labels, {
    'com.docker.compose.project': workspace,
    'dev.ace.seed-role': 'upper',
    'dev.ace.seed-base': base,
  });

  assertEquals(fake.volumes.get(`${workspace}_pgdata`), {
    labels: {
      'com.docker.compose.project': workspace,
      'com.docker.compose.volume': 'pgdata',
      'dev.ace.seed-upper': upper,
    },
    files: 'restored-dump',
    sizeKb: 0,
    options: [
      'type=overlay',
      'device=overlay',
      `o=lowerdir=/var/lib/docker/volumes/${base}/_data,upperdir=/var/lib/docker/volumes/${upper}/_data/upper,workdir=/var/lib/docker/volumes/${upper}/_data/work`,
    ],
  });

  // The probes left nothing behind.
  assertEquals(
    [...fake.volumes.keys()].filter((name) => name.includes('seedprobe')),
    [],
  );

  // A second workspace reuses the snapshot: the source is not read or stopped again.
  const other = 'ace-cru-other-3333cccc';

  fake.calls.length = 0;
  fake.holders[`${source}_pgdata`] = [{ id: 'db-1', state: 'running' }];

  const second = await resultOf(() =>
    Seed.execute({
      docker: fake.docker,
      notice: (notice) => notices.push(notice),
      ...request({
        composeProject: other,
        workspaceName: 'other',
        model: { ...model, volumes: { pgdata: { name: `${other}_pgdata` }, cachedata: {} } },
      }),
    }),
  );

  assertEquals(second.success && second.data[0].paused, []);
  assertEquals(fake.volumes.get(`${other}_pgdata`)?.files, 'restored-dump');
  assertEquals(
    fake.calls.filter((argv) => ['stop', 'start'].includes(argv[0])),
    [],
  );

  assertEquals(
    fake.calls.filter((argv) => argv[0] === 'run').map((argv) => argv.at(-1)),
    [reflinkProbeScript, upperScript, 'true', upperScript, listingScript, listingScript],
  );

  assertEquals(notices, [
    { id: 'volume_snapshot_started', key: 'pgdata', from: 'default' },
    { id: 'volume_seeding', key: 'pgdata', from: 'default', strategy: 'overlay' },
    { id: 'volume_snapshot_reused', key: 'pgdata', from: 'default' },
    { id: 'volume_seeding', key: 'pgdata', from: 'default', strategy: 'overlay' },
  ]);

  // Down -v of the first workspace takes its upper; the snapshot stays for the second.
  fake.volumes.delete(`${workspace}_pgdata`);

  const released = await resultOf(() =>
    Release.execute({
      docker: fake.docker,
      projectId: 'cru',
      own: allOwn,
      composeProject: workspace,
    }),
  );

  assertEquals(released.success && released.data, { removed: [upper], notRemoved: [] });
  assertEquals(fake.volumes.has(base), true);

  // Removing the second workspace leaves the snapshot unused, and it goes.
  fake.volumes.delete(`${other}_pgdata`);
  fake.volumes.delete(`${other}_pgdata_seedupper`);

  const last = await resultOf(() =>
    Release.execute({ docker: fake.docker, projectId: 'cru', own: allOwn }),
  );

  assertEquals(last.success && last.data, { removed: [base], notRemoved: [] });
  assertEquals(fake.volumes.get(`${source}_pgdata`)?.files, 'restored-dump');
});

Deno.test('where overlays cannot mount the seed falls back to a full copy', async () => {
  const fake = fakeDocker({ volumes: defaultStack, overlay: false });

  const result = await resultOf(() => Seed.execute({ docker: fake.docker, ...request() }));

  assertEquals(result.success && result.data[0].strategy, 'copy');
  assertEquals(fake.volumes.get(`${workspace}_pgdata`)?.files, 'restored-dump');
  assertEquals(
    [...fake.volumes.keys()].filter((name) => /seed(probe|base|upper)/.test(name)),
    [],
  );

  const forced = fakeDocker({ volumes: defaultStack, overlay: false });

  const refused = await resultOf(() =>
    Seed.execute({ docker: forced.docker, ...request({ strategy: 'overlay' }) }),
  );

  assertEquals(refused.success ? [] : refused.errors, [{ id: 'volume_overlay_unavailable' }]);
});

Deno.test('seed cleanup keeps to its own project', async () => {
  const fake = fakeDocker({
    volumes: {
      'ace-cru-default-1111aaaa_pgdata_seedbase': {
        labels: { 'dev.ace.seed-role': 'base', 'dev.ace.seed-stack': 'ace-cru-default-1111aaaa' },
      },
      'ace-shop-default-9999ffff_pgdata_seedbase': {
        labels: { 'dev.ace.seed-role': 'base', 'dev.ace.seed-stack': 'ace-shop-default-9999ffff' },
      },
    },
  });

  const released = await resultOf(() =>
    Release.execute({ docker: fake.docker, projectId: 'cru', own: allOwn }),
  );

  assertEquals(released.success && released.data, {
    removed: ['ace-cru-default-1111aaaa_pgdata_seedbase'],
    notRemoved: [],
  });

  assertEquals([...fake.volumes.keys()], ['ace-shop-default-9999ffff_pgdata_seedbase']);
});
