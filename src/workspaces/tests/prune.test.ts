import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import {
  Prune,
  type PruneOutput,
  type PrunedStack,
  prunesAnything,
} from '@/workspaces/operations/prune.ts';
import { fakeDocker, named, withProject } from '@/workspaces/tests/fakes.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

const gone = 'ace-shop-gone-11111111';
const left = 'ace-shop-left-22222222';
const idle = 'ace-shop-idle-55555555';
const other = 'ace-store-main-33333333';

const of = (stack: string, name: string, labels: Record<string, string> = {}) =>
  named(name, { [stackLabel]: stack, ...labels });

// What Docker holds: this checkout's `feature` (running from its folder), a stack whose folder is
// gone and another whose workspace is gone (both under this checkout's workspaces root), what is
// left of a stack with no container (owner unknown, never taken), and a stack of another project.
async function holdings(feature: string, root: string): Promise<Record<string, Inspection[]>> {
  const own = await FetchComposeName.execute({
    project: 'shop',
    workspace: 'feature',
    folder: feature,
  });

  return {
    container: [
      of(own, '/feature-web-1', { [directoryLabel]: feature }),
      of(gone, '/gone-web-1', { [directoryLabel]: join(root, 'shop-workspaces', 'gone') }),
      of(left, '/left-web-1', { [directoryLabel]: join(root, 'shop-workspaces', 'left') }),
      of(other, '/store-web-1', { [directoryLabel]: join(root, 'nowhere') }),
    ],
    network: [
      of(own, 'feature_default'),
      of(gone, 'gone_default'),
      of(left, 'left_default'),
      { ...of(idle, 'idle_default'), Created: '2026-10-01T00:00:00Z' },
    ],
    volume: [
      of(own, 'feature_db'),
      of(gone, 'gone_db'),
      of(left, 'left_db'),
      { ...of(idle, 'idle_db'), CreatedAt: '2026-10-26T12:00:00Z' },
    ],
    image: [
      { ...of(gone, ''), Name: undefined, Id: 'sha256:abc', RepoTags: [] },
      { ...of(left, ''), Name: undefined, RepoTags: ['left-web:latest'] },
      { ...of(idle, ''), Name: undefined, RepoTags: ['idle-web:latest'] },
    ],
  };
}

function pruning(
  directory: string,
  objects: Record<string, Inspection[]>,
  answer?: Parameters<typeof fakeDocker>[0],
) {
  const { trace, events } = tracing();
  const { docker, inspection, calls } = fakeDocker({ listed: (kind) => objects[kind], ...answer });

  const input = {
    directory,
    volumes: false,
    images: false,
    apply: false,
    confirmed: true,
    shown: undefined as PrunedStack[] | undefined,
    listed: undefined as PruneOutput | undefined,
  };

  return {
    prune: (given: Partial<typeof input> = {}) =>
      runWithTrace(trace, () => Prune.execute({ docker, inspection, ...input, ...given })),
    calls,
    events,
  };
}

const goneStack = (root: string, volumes: string[] = [], images: string[] = []) => ({
  composeProject: gone,
  owner: 'leftover' as const,
  folder: join(root, 'shop-workspaces', 'gone'),
  containers: ['gone-web-1'],
  networks: ['gone_default'],
  volumes,
  images,
});

const leftStack = (root: string, volumes: string[] = [], images: string[] = []) => ({
  composeProject: left,
  owner: 'leftover' as const,
  folder: join(root, 'shop-workspaces', 'left'),
  containers: ['left-web-1'],
  networks: ['left_default'],
  volumes,
  images,
});

// `idle` has no container: it is unknown, and without the volumes flag its volume stays.
const idleStack = (volumes: string[], images: string[] = []) => ({
  composeProject: idle,
  owner: 'unknown' as const,
  folder: null,
  measured: '2026-10-26T12:00:00.000Z',
  containers: [],
  networks: ['idle_default'],
  volumes,
  keptVolumes: volumes.length ? [] : ['idle_db'],
  images,
});

const listings = ['container', 'network', 'volume'].map((kind) => `list ${kind} ${stackLabel}`);

Deno.test(
  'Workspaces.Prune lists the leftovers, then the stacks of unknown owner, and never another project',
  () =>
    withProject(async ({ root, primary, feature }) => {
      const { prune, calls, events } = pruning(primary, await holdings(feature, root));

      assertEquals(await prune(), {
        stacks: [goneStack(root), leftStack(root), idleStack([])],
      });

      assertEquals(calls, listings);
      assertEquals(events.at(0), 'Workspaces.Prune started');
      assertEquals(events.at(-1), 'Workspaces.Prune completed');
    }),
);

Deno.test('Workspaces.Prune removes each stack: containers, networks, volumes, then images', () =>
  withProject(async ({ root, primary, feature }) => {
    const { prune, calls } = pruning(primary, await holdings(feature, root));
    const { stacks } = await prune({ volumes: true, images: true, apply: true });

    assertEquals(
      stacks.map(({ volumes, images }) => ({ volumes, images })),
      [
        { volumes: ['gone_db'], images: ['sha256:abc'] },
        { volumes: ['left_db'], images: ['left-web:latest'] },
        { volumes: ['idle_db'], images: ['idle-web:latest'] },
      ],
    );

    // The seed snapshots no workspace will use are looked for before anything is removed.
    assertEquals(calls[4].startsWith('volume ls --filter label='), true);

    assertEquals(calls, [
      ...listings,
      `list image ${stackLabel}`,
      calls[4],
      'rm --force gone-web-1',
      'network rm gone_default',
      'volume rm gone_db',
      'image rm sha256:abc',
      'rm --force left-web-1',
      'network rm left_default',
      'volume rm left_db',
      'image rm left-web:latest',
      'network rm idle_default',
      'volume rm idle_db',
      'image rm idle-web:latest',
    ]);
  }),
);

Deno.test('Workspaces.Prune stops at the object Docker refuses to remove', () =>
  withProject(async ({ root, primary, feature }) => {
    const { prune, calls, events } = pruning(primary, await holdings(feature, root), {
      answer: ([command]) =>
        command === 'network' ? { exitCode: 1, stderr: 'network in use' } : undefined,
    });

    const rejection = await assertRejects(() => prune({ apply: true }), Rejection);

    assertEquals(rejection.errors, [{ id: 'docker_remove_failed' }]);

    assertEquals(rejection.details, {
      stderr: 'network in use',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    });

    assertEquals(calls, [...listings, 'rm --force gone-web-1', 'network rm gone_default']);
    assertEquals(events.at(-1), 'Workspaces.Prune rejected');
  }),
);

Deno.test('Workspaces.Prune removes nothing without a yes, and says what it would remove', () =>
  withProject(async ({ root, primary, feature }) => {
    const { prune, calls, events } = pruning(primary, await holdings(feature, root));

    const rejection = await assertRejects(
      () => prune({ apply: true, confirmed: false }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'confirmation_required' }]);

    assertEquals(rejection.fields, {
      prune: [goneStack(root), leftStack(root), idleStack([])],
    });

    assertEquals(calls, listings);
    assertEquals(events.at(-1), 'Workspaces.Prune rejected');

    // Listing needs no yes, and neither does a project with nothing to remove.
    assertEquals((await prune({ confirmed: false })).stacks.length, 3);

    const clean = pruning(primary, { container: [], network: [], volume: [] });

    assertEquals(await clean.prune({ apply: true, confirmed: false }), { stacks: [] });
  }),
);

Deno.test('Workspaces.Prune applies the stacks that were shown and skips those that changed', () =>
  withProject(async ({ root, primary, feature }) => {
    const objects = await holdings(feature, root);
    const { prune, calls } = pruning(primary, objects);

    const { stacks: shown } = await prune({ volumes: true });

    assertEquals(
      shown.map(({ composeProject }) => composeProject),
      [gone, left, idle],
    );

    // Since the listing: `gone` has no container any more (owner unknown now, so not as shown), `left` runs from a
    // folder that is no workspace of this project's shape, and a new leftover appeared that nobody
    // was shown.
    const fresh = 'ace-shop-fresh-44444444';
    const leftContainer = objects.container.find((object) => object.Name === '/left-web-1')!;

    objects.container = [
      ...objects.container.filter(
        (object) => ![gone, left].includes(object.Config?.Labels?.[stackLabel] ?? ''),
      ),
      of(left, '/left-web-1', { [directoryLabel]: feature }),
      of(fresh, '/fresh-web-1', {
        [directoryLabel]: join(root, 'shop-workspaces', 'fresh'),
      }),
    ];

    const applied = await prune({ volumes: true, apply: true, shown });

    assertEquals(
      applied.stacks.map(({ composeProject }) => composeProject),
      [idle],
    );

    assertEquals((applied as { skipped?: string[] }).skipped, [gone, left]);
    assertEquals(
      calls.filter((call) => !call.startsWith('list ') && !call.startsWith('volume ls')),
      ['network rm idle_default', 'volume rm idle_db'],
    );

    // `left` is as it was shown again: it goes, and the new leftover stays.
    objects.container = [
      ...objects.container.filter((object) => object.Name !== '/left-web-1'),
      leftContainer,
    ];

    const { stacks } = await prune({ volumes: true, apply: true, shown });

    assertEquals(
      stacks.map(({ composeProject }) => composeProject),
      [left, idle],
    );

    assertEquals(
      calls.filter((call) => call.includes('fresh')),
      [],
    );
  }),
);

const scans = (calls: string[]) => calls.filter((call) => call.startsWith('list '));

Deno.test('Workspaces.Prune with a yes and nothing listed first reads Docker once', () =>
  withProject(async ({ root, primary, feature }) => {
    const { prune, calls } = pruning(primary, await holdings(feature, root));
    const { stacks } = await prune({ apply: true, confirmed: true });

    assertEquals(
      stacks.map(({ composeProject }) => composeProject),
      [gone, left, idle],
    );

    assertEquals(scans(calls), listings);
  }),
);

Deno.test('Workspaces.Prune applies the listing it gave without reading Docker again', () =>
  withProject(async ({ root, primary, feature }) => {
    const { prune, calls } = pruning(primary, await holdings(feature, root));
    const listed = await prune({ volumes: true });
    const applied = await prune({ volumes: true, apply: true, confirmed: true, listed });

    assertEquals(applied.stacks, listed.stacks);

    // One read of each kind, all of them from the listing; the removals follow what was shown.
    assertEquals(scans(calls), listings);

    assertEquals(
      calls.filter((call) => !call.startsWith('list ') && !call.startsWith('volume ls')),
      [
        'rm --force gone-web-1',
        'network rm gone_default',
        'volume rm gone_db',
        'rm --force left-web-1',
        'network rm left_default',
        'volume rm left_db',
        'network rm idle_default',
        'volume rm idle_db',
      ],
    );
  }),
);

Deno.test('Workspaces.Prune removes nothing from a listing without a yes', () =>
  withProject(async ({ root, primary, feature }) => {
    const { prune, calls } = pruning(primary, await holdings(feature, root));
    const listed = await prune();

    const rejection = await assertRejects(
      () => prune({ apply: true, confirmed: false, listed }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'confirmation_required' }]);
    assertEquals(rejection.fields, { prune: listed.stacks });
    assertEquals(calls, listings);
  }),
);

Deno.test('Workspaces.Prune says which seed snapshots Docker refused to remove', () =>
  withProject(async ({ root, primary, feature }) => {
    const own = await FetchComposeName.execute({
      project: 'shop',
      workspace: 'default',
      folder: primary,
    });

    const base = `${own}_db_seedbase`;

    const refusing = pruning(primary, await holdings(feature, root), {
      answer: ([command, subcommand, name]) => {
        if (command === 'volume' && subcommand === 'ls') {
          return { stdout: `${base}\tbase\t\t${own}\t\n` };
        }

        return name === base ? { exitCode: 1, stderr: 'volume is in use' } : undefined;
      },
    });

    const result = await refusing.prune({ volumes: true, apply: true });

    assertEquals((result as { volumesNotRemoved?: string[] }).volumesNotRemoved, [base]);
  }),
);

Deno.test('Workspaces.Prune with volumes releases nothing when there is nothing to prune', () =>
  withProject(async ({ primary }) => {
    const clean = pruning(primary, { container: [], network: [], volume: [] });

    assertEquals(await clean.prune({ volumes: true, apply: true }), { stacks: [] });
    assertEquals(
      clean.calls.filter((call) => !call.startsWith('volume ls')),
      listings,
    );
  }),
);

Deno.test('Workspaces.Prune keeps the volumes of a stack of unknown owner unless asked', () =>
  withProject(async ({ root, primary, feature }) => {
    const volumeOnly = 'ace-shop-vol-66666666';
    const objects = await holdings(feature, root);

    objects.volume = [
      ...objects.volume,
      of(volumeOnly, 'vol_data'),
      of('ace-store-idle-77777777', 'store_data'),
    ];

    const { prune, calls } = pruning(primary, objects);

    // Without --volumes: its networks go, its volumes stay and are said; a stack with nothing but
    // volumes is not removable and is named as such.
    const without = await prune();

    assertEquals(without.stacks, [goneStack(root), leftStack(root), idleStack([])]);

    assertEquals((without as { onlyVolumes?: unknown }).onlyVolumes, [
      { composeProject: volumeOnly, volumes: ['vol_data'], measured: null },
    ]);

    // With --volumes the volume-only stack is removable, and its volumes go.
    const withVolumes = await prune({ volumes: true });

    assertEquals(
      withVolumes.stacks.map(({ composeProject }) => composeProject),
      [gone, left, idle, volumeOnly],
    );

    assertEquals(withVolumes.stacks.at(-1), {
      composeProject: volumeOnly,
      owner: 'unknown' as const,
      folder: null,
      measured: null,
      containers: [],
      networks: [],
      volumes: ['vol_data'],
      keptVolumes: [],
      images: [],
    });

    assertEquals((withVolumes as { onlyVolumes?: unknown }).onlyVolumes, undefined);

    await prune({ apply: true });

    assertEquals(
      calls.filter(
        (call) =>
          call.includes('vol_data') || call.includes('store_data') || call.includes('idle_db'),
      ),
      [],
    );
  }),
);

Deno.test('Workspaces.Prune lists the seed snapshots of this checkout that nothing will use', () =>
  withProject(async ({ root, primary, feature }) => {
    const own = await FetchComposeName.execute({
      project: 'shop',
      workspace: 'default',
      folder: primary,
    });

    const theirs = 'ace-shop-default-44444444';

    const rows = [
      `${own}_db_seedbase\tbase\t\t${own}\t`,
      // Used by the upper of a stack that goes, so nothing will use it.
      `${own}_log_seedbase\tbase\t\t${own}\t`,
      `gone_db\tupper\t${own}_log_seedbase\t\t${gone}`,
      // Used by a workspace that stays.
      `${own}_kept_seedbase\tbase\t\t${own}\t`,
      `kept_upper\tupper\t${own}_kept_seedbase\t\tace-shop-feature-99999999`,
      `${theirs}_db_seedbase\tbase\t\t${theirs}\t`,
    ];

    const removed = new Set<string>();

    const answer = {
      answer: ([command, subcommand, name]: string[]) => {
        if (command === 'volume' && subcommand === 'rm') {
          removed.add(name);
        }

        const held = rows.filter((row) => !removed.has(row.split('\t')[0]));

        return command === 'volume' && subcommand === 'ls'
          ? { stdout: held.join('\n') }
          : undefined;
      },
    };

    const objects = await holdings(feature, root);
    const snapshots = [`${own}_db_seedbase`, `${own}_log_seedbase`];
    const listing = pruning(primary, objects, answer);
    const listed = await listing.prune({ volumes: true });

    assertEquals((listed as { snapshots?: string[] }).snapshots, snapshots);

    const unasked = await assertRejects(
      () => listing.prune({ volumes: true, apply: true, confirmed: false }),
      Rejection,
    );

    assertEquals(unasked.fields.pruneSnapshots, snapshots);

    const applying = pruning(primary, objects, answer);
    const done = await applying.prune({ volumes: true, apply: true, listed });

    assertEquals((done as { snapshots?: string[] }).snapshots, snapshots);

    assertEquals(
      applying.calls.filter((call) => call.startsWith('volume rm') && call.includes('seedbase')),
      snapshots.map((name) => `volume rm ${name}`),
    );

    // Without --volumes no snapshot is looked at.
    assertEquals(((await listing.prune()) as { snapshots?: string[] }).snapshots, undefined);
  }),
);

Deno.test('Workspaces.Prune asks about snapshots even when no stack is left over', () =>
  withProject(async ({ primary }) => {
    const own = await FetchComposeName.execute({
      project: 'shop',
      workspace: 'default',
      folder: primary,
    });

    const { prune } = pruning(
      primary,
      { container: [], network: [], volume: [] },
      {
        answer: ([command, subcommand]) =>
          command === 'volume' && subcommand === 'ls'
            ? { stdout: `${own}_db_seedbase\tbase\t\t${own}\t` }
            : undefined,
      },
    );

    const unasked = await assertRejects(
      () => prune({ volumes: true, apply: true, confirmed: false }),
      Rejection,
    );

    assertEquals(unasked.errors, [{ id: 'confirmation_required' }]);
  }),
);

Deno.test('Workspaces.Prune lists a snapshot whose checkout is gone, and leaves it', () =>
  withProject(async ({ root, primary }) => {
    const lost = 'ace-shop-default-44444444_db_seedbase';
    const checkout = join(root, 'moved-away');
    const rows = `${lost}\tbase\t\tace-shop-default-44444444\t\t${checkout}`;

    const answer = {
      answer: ([command, subcommand]: string[]) =>
        command === 'volume' && subcommand === 'ls' ? { stdout: rows } : undefined,
    };

    const nothing = { container: [], network: [], volume: [], image: [] };
    const { prune, calls } = pruning(primary, nothing, answer);
    const done = await prune({ volumes: true, apply: true, confirmed: false });

    assertEquals((done as { unknownSnapshots?: unknown }).unknownSnapshots, [
      { snapshot: lost, checkout, command: `docker volume rm ${lost}` },
    ]);

    assertEquals(
      calls.filter((call) => call.startsWith('volume rm')),
      [],
    );

    // With something to confirm, the question carries them too.
    const mine = `mine\tbase\t\tace-shop-default-44444444\t\t${await canonical(primary)}`;

    const both = pruning(primary, nothing, {
      answer: ([command, subcommand]: string[]) =>
        command === 'volume' && subcommand === 'ls' ? { stdout: `${rows}\n${mine}` } : undefined,
    });

    const asked = await assertRejects(
      () => both.prune({ volumes: true, apply: true, confirmed: false }),
      Rejection,
    );

    assertEquals(asked.fields.unknownSnapshots, [
      { snapshot: lost, checkout, command: `docker volume rm ${lost}` },
    ]);
  }),
);

Deno.test('a prune listing removes something when it has a stack or a seed snapshot', () => {
  const stack: PrunedStack = {
    composeProject: 'ace-shop-gone-12345678',
    owner: 'leftover',
    folder: '/work/shop-workspaces/gone',
    containers: ['c1'],
    networks: [],
    volumes: [],
    images: [],
  };

  assertEquals(
    [
      prunesAnything({ stacks: [] }),
      prunesAnything({ stacks: [], snapshots: [] }),
      prunesAnything({ stacks: [stack] }),
      prunesAnything({ stacks: [], snapshots: ['ace-seed-shop-pgdata'] }),
    ],
    [false, false, true, true],
  );
});
