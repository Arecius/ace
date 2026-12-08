import { assert, assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { notices, renderNotice } from '@/cli/notices.ts';
import { shardNotice, waitNotice } from '@/tasks/lib/slotNotices.ts';

const gib = 1024 ** 3;

// Every sentence a notice becomes, one by one: the words a person read before notices were values.
Deno.test('a notice renders as the sentence it always was', () => {
  const lines: [Parameters<typeof renderNotice>[0], string][] = [
    [
      { id: 'volume_starts_empty', reason: 'no_workspace', key: 'pgdata', from: 'default' },
      'Volume pgdata starts empty: there is no workspace default to seed it from',
    ],
    [
      { id: 'volume_starts_empty', reason: 'no_volume', key: 'pgdata', from: 'default' },
      'Volume pgdata starts empty: workspace default has no such volume yet',
    ],
    [
      { id: 'volume_snapshot_started', key: 'pgdata', from: 'default' },
      'Snapshotting volume pgdata of workspace default for overlays (full copy, once)',
    ],
    [
      { id: 'volume_snapshot_reused', key: 'pgdata', from: 'default' },
      'Reusing the snapshot of volume pgdata of workspace default made for an earlier workspace',
    ],
    [
      { id: 'volume_source_stopping', key: 'pgdata', from: 'default', services: ['db', 'job'] },
      'Stopping db, job of workspace default so that volume pgdata is copied while nothing writes to it',
    ],
    [
      { id: 'volume_source_started', key: 'pgdata', from: 'default', services: ['db', 'job'] },
      'Started db, job of workspace default again',
    ],
    [
      { id: 'workspace_branch_checked_out', branch: 'ace/feature', folder: '/w/feature' },
      'Checked out branch ace/feature in /w/feature',
    ],
    [
      { id: 'workspace_links_repaired', paths: ['/w/feature', '/w/feature/ace.yaml'] },
      'Repaired the links a move of the project broke: /w/feature, /w/feature/ace.yaml',
    ],
    [
      { id: 'volume_seeding', key: 'pgdata', from: 'default', strategy: 'overlay' },
      'Seeding volume pgdata from workspace default (overlay)',
    ],
    [
      { id: 'volume_seeding', key: 'pgdata', from: 'default', strategy: 'reflink' },
      'Seeding volume pgdata from workspace default (reflink)',
    ],
    [
      {
        id: 'build_maintenance_setting_invalid',
        variable: 'ACE_BUILD_IMAGE_HOURS',
        label: 'image',
      },
      '[build] ACE_BUILD_IMAGE_HOURS must be a finite number of hours at least zero; image prune skipped',
    ],
    [{ id: 'build_cache_prune_skipped' }, '[build] cache prune skipped: slot folder unavailable'],
    [
      { id: 'build_cache_pruning', hours: 24 },
      '[build] cache prune: removing BuildKit entries unused for 24h',
    ],
    [
      { id: 'build_cache_prune_unfinished' },
      '[build] cache prune did not finish successfully; build continues',
    ],
    [{ id: 'build_cache_prune_failed' }, '[build] cache prune failed; build continues'],
    [{ id: 'build_image_prune_skipped' }, '[build] image prune skipped: slot folder unavailable'],
    [
      { id: 'build_image_churn', count: 10, service: 'app', hours: 24 },
      '[build] 10 images of app in the last 24h: it changes with the files its build copies. Mounting them instead of copying them avoids an image per edit',
    ],
    [{ id: 'build_images_removed', count: 2, hours: 6 }, '[build] removed 2 builds unused for 6h'],
    [{ id: 'build_images_removed', count: 1, hours: 6 }, '[build] removed 1 build unused for 6h'],
    [
      { id: 'build_image_prune_unfinished' },
      '[build] image prune did not finish; the next build goes on',
    ],
    [{ id: 'build_image_prune_failed' }, '[build] image prune failed; build continues'],
    [
      { id: 'build_slot_waiting', held: 4, capacity: 8 },
      '[build] waiting for a machine slot: 4 of 8 CPUs held by other runs',
    ],
    [
      { id: 'build_image_reused', service: 'app', saved: 12 },
      '[build] reused the app image from an identical build (saved about 12s)',
    ],
    [
      { id: 'build_identical_waiting', stack: 'ace-shop-default-0000abcd' },
      '[build] waiting for an identical build by ace-shop-default-0000abcd to finish',
    ],
    [
      { id: 'build_identical_waiting', stack: null },
      '[build] waiting for an identical build to finish',
    ],
    [
      { id: 'build_image_rebuilt_same', service: 'app' },
      '[build] the app image was built again and came out the same: a file its build does not use changed. A .dockerignore that lets through only what the Dockerfile copies avoids this build',
    ],
    [
      { id: 'build_finished', services: ['app', 'worker'], seconds: 3.5 },
      '[build] built app, worker in 3.5s',
    ],
    [{ id: 'build_finished', services: ['app'], seconds: 0 }, '[build] built app in 0s'],
    [
      { id: 'deploy_tag_pushing', tag: 'deploy/pushed/20261031T050817Z-succeeded' },
      'Pushing the deploy tag deploy/pushed/20261031T050817Z-succeeded to origin; approve the SSH key if your agent asks.',
    ],
    [{ id: 'slot_acquired', task: 'test', seconds: 7 }, '[test] got a machine slot after 7s'],
    [
      { id: 'init_compose_files_ignored', files: ['docker-compose.yml', 'compose.yml'] },
      'Also found docker-compose.yml, compose.yml: Compose reads only the first default name, and so does ace.yaml. Add them to compose.files if they belong.',
    ],
    [
      { id: 'init_compose_include_unread' },
      'The Compose file includes other files: their services and ports are not in ace.yaml. Add them by hand.',
    ],
    [
      { id: 'init_services_with_profiles', services: ['worker', 'mail'] },
      'Left out because they have a profile: worker, mail. Add the profile to compose.profiles to start them.',
    ],
    [
      { id: 'init_port_unsupported', service: 'cache', port: '7000-7005:7000-7005' },
      'cache publishes 7000-7005:7000-7005, which Ace cannot reserve (a range or another protocol). Declare it by hand.',
    ],
    [
      { id: 'init_endpoint_unchosen', endpoints: ['web', 'admin'] },
      'No default endpoint: web, admin all look like HTTP. Set defaults.endpoint for ace open.',
    ],
    [
      { id: 'init_volumes_not_seeded', volumes: ['pgdata', 'cache'] },
      'Not seeded: pgdata, cache. A new workspace starts with them empty. To give it a copy of the ones in default, add seed: default to the volume in ace.yaml, or pass --seed all or --seed <volume> to ace init.',
    ],
    [
      { id: 'init_repository_missing' },
      'This folder is not a Git repository, so ace up -w <name> is refused. Run git init and commit your files, or set workspaces.mode: directory in ace.yaml for a stack that runs only images.',
    ],
    [
      { id: 'init_environment_file_unignored', files: ['.env.web'] },
      'Git does not ignore .env.web: add it to .gitignore. A new workspace gets its own copy, and a copy Git does not ignore blocks ace workspace remove.',
    ],
    [
      { id: 'init_environment_file_unignored', files: ['.env', '.env.web'] },
      'Git does not ignore .env and .env.web: add them to .gitignore. A new workspace gets its own copy, and a copy Git does not ignore blocks ace workspace remove.',
    ],
    [
      {
        id: 'init_project_below_top',
        projectPath: 'services/api',
        top: '/work/acme',
        folder: '/work/acme-workspaces',
      },
      'This project is in services/api of the repository at /work/acme. Its workspaces will be worktrees of the whole repository in /work/acme-workspaces.',
    ],
    [
      { id: 'init_commit_needed', files: ['compose.yaml', 'compose.override.yaml'] },
      'Commit compose.yaml and compose.override.yaml before ace up -w <name>: a new workspace is a worktree of the commit you are on and holds only what is committed. Commit ace.yaml too, so each branch carries its own.',
    ],
  ];

  for (const [notice, line] of lines) {
    assertEquals(renderNotice(notice), line);
  }
});

Deno.test('the shard header names how the count was chosen, and memory when it is budgeted', () => {
  assertEquals(
    renderNotice(shardNotice('test', 2, { by: 'flag' }, null)),
    'test  2 shards (--shards 2)',
  );

  assertEquals(
    renderNotice(shardNotice('test', 1, { by: 'arguments' }, null)),
    'test  1 shard (arguments after --)',
  );

  assertEquals(
    renderNotice(shardNotice('test', 3, { by: 'fixed' }, null)),
    'test  3 shards (set in ace.yaml)',
  );

  const auto = {
    by: 'auto',
    capacity: { cpus: 16, memoryBytes: gib },
    held: { cpus: 0, memoryBytes: gib / 2 },
  } as const;

  assertEquals(
    renderNotice(shardNotice('test', 2, auto, gib / 4)),
    'test  2 shards (auto: 16 CPUs; 1g memory, 512m held by other runs)',
  );

  assertEquals(
    renderNotice(shardNotice('test', 2, { ...auto, held: { cpus: 2.5, memoryBytes: 0 } }, null)),
    'test  2 shards (auto: 16 CPUs, 2.5 held by other runs)',
  );

  assertEquals(shardNotice('test', 2, { by: 'flag' }, null), {
    id: 'shard_run_started',
    task: 'test',
    shards: 2,
    by: 'flag',
    memoryBytes: null,
  });
});

Deno.test('the wait names who holds the slots, one entry per run, and memory when budgeted', () => {
  const holders = [
    {
      cpus: 2,
      memoryBytes: 0,
      pid: 11,
      owner: { stack: 'shop-review', task: 'test', shard: 0, shards: 2 },
    },
    {
      cpus: 2,
      memoryBytes: 0,
      pid: 11,
      owner: { stack: 'shop-review', task: 'test', shard: 1, shards: 2 },
    },
    { cpus: 1, memoryBytes: 0, pid: 12, owner: { stack: 'shop', task: 'lint' } },
    { cpus: 1, memoryBytes: 0, pid: 13, owner: null },
    { cpus: 1, memoryBytes: 0, pid: null, owner: null },
  ];

  const held = { cpus: 6, memoryBytes: gib / 2 };
  const capacity = { cpus: 8, memoryBytes: gib };

  assertEquals(
    renderNotice(waitNotice('test', held, holders, capacity, false)),
    '[test] waiting for a machine slot: 6 of 8 CPUs held by shop-review/test (2 shards), shop/lint, a run (pid 13), a run',
  );

  assertEquals(
    renderNotice(waitNotice('2/4', held, [], capacity, true)),
    '[2/4] waiting for a machine slot: 6 of 8 CPUs and 512m of 1g memory held by other runs',
  );

  assertEquals(waitNotice('test', held, holders.slice(2, 3), capacity, false), {
    id: 'slot_waiting',
    label: 'test',
    heldCpus: 6,
    heldMemoryBytes: gib / 2,
    capacityCpus: 8,
    capacityMemoryBytes: null,
    holderStacks: ['shop'],
    holderTasks: ['lint'],
    holderShards: [null],
    holderPids: [12],
  });
});

// The identifiers the code below the command line emits: `notice({ id: '...' })` and the builders
// in slotNotices.ts. Each has its words, and each word is said somewhere.
async function emittedIdentifiers(): Promise<Set<string>> {
  const root = join(dirname(dirname(fromFileUrl(import.meta.url))), 'src');
  const found = new Set<string>();

  async function walk(folder: string): Promise<void> {
    for await (const entry of Deno.readDir(folder)) {
      const path = join(folder, entry.name);

      if (entry.isDirectory && entry.name !== 'tests' && path !== join(root, 'cli')) {
        await walk(path);
      } else if (entry.isFile && entry.name.endsWith('.ts')) {
        const text = await Deno.readTextFile(path);

        const calls = path.endsWith('slotNotices.ts')
          ? text.matchAll(/\bid:\s*'([a-z]+(?:_[a-z]+)+)'/g)
          : text.matchAll(/\b(?:notice|announce)\(\s*\{\s*id:\s*'([a-z]+(?:_[a-z]+)+)'/g);

        for (const call of calls) {
          found.add(call[1]);
        }
      }
    }
  }

  await walk(root);

  return found;
}

Deno.test(
  'every notice the code can emit has its words, and every entry is emitted somewhere',
  async () => {
    const emitted = [...(await emittedIdentifiers())].sort();
    const entries = [...new Set(Object.keys(notices).map((key) => key.split(':')[0]))].sort();

    assert(emitted.length > 20, `found ${emitted.length} identifiers`);
    assertEquals(
      emitted.filter((id) => !entries.includes(id)),
      [],
    );

    assertEquals(
      entries.filter((id) => !emitted.includes(id)),
      [],
    );
  },
);
