import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/infrastructure/docker.ts';
import { composeProjectName } from '@/projects/compose-name.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { Prune, type PrunedStack } from '@/workspaces/operations/prune.ts';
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
  const own = await composeProjectName({ project: 'shop', workspace: 'feature', folder: feature });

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
      of(idle, 'idle_default'),
    ],
    volume: [of(own, 'feature_db'), of(gone, 'gone_db'), of(left, 'left_db'), of(idle, 'idle_db')],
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
  };

  return {
    prune: (given: Partial<typeof input> = {}) =>
      runWithTrace(trace, () => Prune.execute({ docker, inspection, ...input, ...given })),
    calls,
    events,
  };
}

const listings = ['container', 'network', 'volume'].map((kind) => `list ${kind} ${stackLabel}`);

Deno.test(
  'Workspaces.Prune lists the leftovers of this checkout and never a stack of unknown owner',
  () =>
    withProject(async ({ root, primary, feature }) => {
      const { prune, calls, events } = pruning(primary, await holdings(feature, root));

      assertEquals(await prune(), {
        stacks: [
          {
            composeProject: gone,
            folder: join(root, 'shop-workspaces', 'gone'),
            containers: ['gone-web-1'],
            networks: ['gone_default'],
            volumes: [],
            images: [],
          },
          {
            composeProject: left,
            folder: join(root, 'shop-workspaces', 'left'),
            containers: ['left-web-1'],
            networks: ['left_default'],
            volumes: [],
            images: [],
          },
        ],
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
      ],
    );

    assertEquals(calls.slice(0, 13), [
      ...listings,
      `list image ${stackLabel}`,
      'rm --force gone-web-1',
      'network rm gone_default',
      'volume rm gone_db',
      'image rm sha256:abc',
      'rm --force left-web-1',
      'network rm left_default',
      'volume rm left_db',
      'image rm left-web:latest',
      calls[12],
    ]);

    // With the volumes go the seed snapshots no workspace uses any more.
    assertEquals(calls.length, 13);
    assertEquals(calls[12].startsWith('volume ls --filter label='), true);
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
      prune: [
        {
          composeProject: gone,
          folder: join(root, 'shop-workspaces', 'gone'),
          containers: ['gone-web-1'],
          networks: ['gone_default'],
          volumes: [],
          images: [],
        },
        {
          composeProject: left,
          folder: join(root, 'shop-workspaces', 'left'),
          containers: ['left-web-1'],
          networks: ['left_default'],
          volumes: [],
          images: [],
        },
      ],
    });

    assertEquals(calls, listings);
    assertEquals(events.at(-1), 'Workspaces.Prune rejected');

    // Listing needs no yes, and neither does a project with nothing to remove.
    assertEquals((await prune({ confirmed: false })).stacks.length, 2);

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
      [gone, left],
    );

    // Since the listing: `gone` has no container any more (owner unknown now), `left` runs from a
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

    assertEquals(applied.stacks, []);
    assertEquals((applied as { skipped?: string[] }).skipped, [gone, left]);
    assertEquals(
      calls.filter((call) => !call.startsWith('list ') && !call.startsWith('volume ls')),
      [],
    );

    // `left` is as it was shown again: it goes, and the new leftover stays.
    objects.container = [
      ...objects.container.filter((object) => object.Name !== '/left-web-1'),
      leftContainer,
    ];

    const { stacks } = await prune({ volumes: true, apply: true, shown });

    assertEquals(
      stacks.map(({ composeProject }) => composeProject),
      [left],
    );

    assertEquals(
      calls.filter((call) => call.includes('fresh')),
      [],
    );
  }),
);

Deno.test('Workspaces.Prune says which seed snapshots Docker refused to remove', () =>
  withProject(async ({ root, primary, feature }) => {
    const base = 'ace-shop-default-44444444_db_seedbase';

    const refusing = pruning(primary, await holdings(feature, root), {
      answer: ([command, subcommand, name]) => {
        if (command === 'volume' && subcommand === 'ls') {
          return { stdout: `${base}\tbase\t\tace-shop-default-44444444\t\n` };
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
    assertEquals(clean.calls, listings);
  }),
);
