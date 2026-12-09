// The lines Ace says while it works, as a person reads them. A domain hands over a notice (an
// identifier and named parameters, `src/core/notice.ts`); the words are all here.
import type { Notice } from '@/core/notice.ts';
import type { SlotAmount, SlotHolder } from '@/slots/pool.ts';
import type { ShardChoice } from '@/tasks/shards.ts';
import { fillTemplate } from '@/cli/output.ts';

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Bytes the way ace.yaml writes them: `512m`, `1.5g`.
export function formatBytes(bytes: number): string {
  const [unit, size] = (
    [
      ['g', 1024 ** 3],
      ['m', 1024 ** 2],
      ['k', 1024],
    ] as const
  ).find(([, value]) => bytes >= value) ?? ['', 1];

  return `${Math.round((bytes / size) * 10) / 10}${unit}`;
}

const formatCpus = (cpus: number) => String(Math.round(cpus * 1000) / 1000);

// Why the count is what it is: the machine's CPUs, the flag, the arguments or ace.yaml.
function shardReason(count: number, choice: ShardChoice, memoryBytes: number | null): string {
  if (choice.by === 'auto') {
    const { capacity, held } = choice;

    return [
      `auto: ${formatCpus(capacity.cpus)} CPUs`,
      held.cpus ? `, ${formatCpus(held.cpus)} held by other runs` : '',
      memoryBytes === null ? '' : `; ${formatBytes(capacity.memoryBytes)} memory`,
      memoryBytes !== null && held.memoryBytes
        ? `, ${formatBytes(held.memoryBytes)} held by other runs`
        : '',
    ].join('');
  }

  if (choice.by === 'flag') {
    return `--shards ${count}`;
  }

  return choice.by === 'arguments' ? 'arguments after --' : 'set in ace.yaml';
}

// `test  6 shards (auto: 8 CPUs, 2 held by other runs)`; memory is named when the shards budget it.
export function shardHeader(
  task: string,
  count: number,
  choice: ShardChoice,
  memoryBytes: number | null,
): string {
  return `${task}  ${plural(count, 'shard')} (${shardReason(count, choice, memoryBytes)})`;
}

// What `ace doctor` says of its finding `workspaces_old_folder`.
export function oldWorkspacesLine(folder: string, workspaces: string[]): string {
  return `Folder workspaces from before this project used worktrees are in ${folder}: ${workspaces.join(', ')}. Ace no longer lists them from here. Run ace from inside one to use it, or to remove it: ace down there, then delete its folder.`;
}

// The name of a run, and how many of its shards hold slots.
function holderLabel(key: string, shards: number): string {
  const name = key.split('\0')[0];

  return shards ? `${name} (${plural(shards, 'shard')})` : name;
}

// `shop-review/test (4 shards)`: who holds slots, one entry per run, in the order they answered.
export function describeHolders(holders: SlotHolder[]): string {
  const runs = new Map<string, number>();

  for (const { owner, pid } of holders) {
    const name = owner
      ? `${owner.stack}/${owner.task}`
      : `a run${pid === null ? '' : ` (pid ${pid})`}`;

    const key = owner ? `${name}\0${pid}` : `${name}\0${runs.size}`;

    runs.set(key, (runs.get(key) ?? 0) + (owner?.shard === undefined ? 0 : 1));
  }

  return [...runs].map(([key, shards]) => holderLabel(key, shards)).join(', ');
}

export function describeWait(
  held: SlotAmount,
  holders: SlotHolder[],
  capacity: SlotAmount,
  budgetsMemory: boolean,
): string {
  const named = describeHolders(holders) || 'other runs';

  return `waiting for a machine slot: ${describeHeld(
    held,
    capacity,
    budgetsMemory,
  )} held by ${named}`;
}

// `8 of 8 CPUs`, with memory when the request budgets it.
function describeHeld(held: SlotAmount, capacity: SlotAmount, budgetsMemory: boolean): string {
  const cpus = `${formatCpus(held.cpus)} of ${formatCpus(capacity.cpus)} CPUs`;

  const memory = budgetsMemory
    ? ` and ${formatBytes(held.memoryBytes)} of ${formatBytes(capacity.memoryBytes)} memory`
    : '';

  return `${cpus}${memory}`;
}

const numbers = (value: unknown) => value as number;

// How the shard count was chosen, read from the parameters of a `shard_run_started` notice.
function shardChoiceOf(notice: Notice): ShardChoice {
  const by = notice.by as ShardChoice['by'];

  if (by !== 'auto') {
    return { by };
  }

  return {
    by,
    capacity: {
      cpus: numbers(notice.capacityCpus),
      memoryBytes: numbers(notice.capacityMemoryBytes),
    },
    held: { cpus: numbers(notice.heldCpus), memoryBytes: numbers(notice.heldMemoryBytes) },
  };
}

// The runs holding slots, read from the parallel lists of a `slot_waiting` notice.
function holdersOf(notice: Notice): SlotHolder[] {
  const stacks = notice.holderStacks as (string | null)[];
  const tasks = notice.holderTasks as string[];
  const shards = notice.holderShards as (number | null)[];
  const pids = notice.holderPids as (number | null)[];

  return stacks.map((stack, index) => ({
    cpus: 0,
    memoryBytes: 0,
    pid: pids[index],
    owner:
      stack === null
        ? null
        : {
            stack,
            task: tasks[index],
            ...(shards[index] === null ? {} : { shard: shards[index] as number }),
          },
  }));
}

// A notice whose line depends on its numbers: the entry is the function that writes it.
type Line = string | ((notice: Notice) => string);

// The workspace a command works on, where there is one.
const forWorkspace = (notice: Notice) =>
  notice.workspace === null ? '' : ` for workspace ${notice.workspace}`;

// What a person reads for each identifier. `{notice.<parameter>}` is filled from the notice's
// parameter of that name; a line under `<id>:<reason>` goes with that `reason` of the notice.
export const notices: Record<string, Line> = {
  'volume_starts_empty:no_workspace':
    'Volume {notice.key} starts empty: there is no workspace {notice.from} to seed it from',
  'volume_starts_empty:no_volume':
    'Volume {notice.key} starts empty: workspace {notice.from} has no such volume yet',
  volume_snapshot_started:
    'Snapshotting volume {notice.key} of workspace {notice.from} for overlays (full copy, once)',
  volume_snapshot_reused:
    'Reusing the snapshot of volume {notice.key} of workspace {notice.from} made for an earlier workspace',
  volume_seeding: 'Seeding volume {notice.key} from workspace {notice.from} ({notice.strategy})',
  volume_source_stopping: (notice) =>
    `Stopping ${(notice.services as string[]).join(', ')} of workspace ${notice.from} so that volume ${notice.key} is copied while nothing writes to it`,
  volume_source_started: (notice) =>
    `Started ${(notice.services as string[]).join(', ')} of workspace ${notice.from} again`,

  proxy_started: (notice) => `Started the shared proxy${forWorkspace(notice)}`,
  proxy_replaced: (notice) =>
    `Replaced the shared proxy container with a new one${forWorkspace(notice)}`,
  proxy_step_failed: (notice) =>
    `The shared proxy step failed${forWorkspace(notice)} (${notice.error})${
      notice.stderr ? `: ${notice.stderr}` : ''
    }. The command went on; ace proxy up brings the proxy up to date.`,
  proxy_replacement_failed: (notice) =>
    `Removed the previous shared proxy container${forWorkspace(notice)}, and its replacement did not start: no proxy is running. Once the cause is fixed, ace proxy up starts it.`,
  share_removal_failed: (notice) =>
    `Could not remove ${
      notice.endpoint
        ? `the share of endpoint ${notice.endpoint} (${notice.provider} tunnel)`
        : 'the shares of the stack'
    }: ${notice.stderr}. The command went on; ace share --stop${
      notice.workspace === 'default' ? '' : ` -w ${notice.workspace}`
    } tries again.`,
  share_removed: 'Removed the share of endpoint {notice.endpoint} ({notice.provider} tunnel)',
  proxy_reloaded: (notice) => `Reloaded the routes of the shared proxy${forWorkspace(notice)}`,
  proxy_removed: (notice) =>
    `Removed the shared proxy${forWorkspace(notice)}, as no running stack routes through it`,
  proxy_network_connected: 'Connected the shared proxy to network {notice.network}',
  proxy_network_disconnected: 'Disconnected the shared proxy from network {notice.network}',

  snapshot_deleted: 'Deleted seed snapshot {notice.snapshot}, which no workspace uses any more',
  worktree_forgotten:
    'Git no longer records the worktree deleted from {notice.folder}: it forgets deleted worktrees before it adds one',
  workspace_files_added: (notice) =>
    `Added to workspace ${notice.workspace}: ${(notice.files as string[]).join(', ')}`,
  workspace_branch_checked_out: 'Checked out branch {notice.branch} in {notice.folder}',
  workspace_worktree_shared: (notice) =>
    notice.branch
      ? `Workspace ${notice.workspace} uses the worktree at ${notice.folder}, already there for this repository on branch ${notice.branch}.`
      : `Workspace ${notice.workspace} uses the worktree at ${notice.folder}, already there for this repository, on no branch${notice.commit ? ` (commit ${(notice.commit as string).slice(0, 12)})` : ''}.`,
  workspace_worktree_kept: (notice) => {
    const projects = (notice.projects as string[]).join(', ');
    const failure = notice.failure ? ` (${notice.failure})` : '';

    const why = notice.known
      ? `${projects} still ${(notice.projects as string[]).length === 1 ? 'has' : 'have'} a stack or data in workspace ${notice.workspace}`
      : `Ace could not tell whether ${projects || 'the other projects of the repository'} still use it${failure}`;

    return `The worktree at ${notice.folder} stays: ${why}. Only ${notice.project}'s containers, networks and volumes were removed.`;
  },
  workspace_links_repaired: (notice) =>
    `Repaired the links a move of the project broke: ${(notice.paths as string[]).join(', ')}`,

  build_maintenance_setting_invalid:
    '[build] {notice.variable} must be a finite number of hours at least zero; {notice.label} prune skipped',
  build_cache_prune_skipped: '[build] cache prune skipped: slot folder unavailable',
  build_cache_pruning: '[build] cache prune: removing BuildKit entries unused for {notice.hours}h',
  build_cache_prune_unfinished: '[build] cache prune did not finish successfully; build continues',
  build_cache_prune_failed: '[build] cache prune failed; build continues',
  build_image_prune_skipped: '[build] image prune skipped: slot folder unavailable',
  build_image_churn:
    '[build] {notice.count} images of {notice.service} in the last {notice.hours}h: it changes with the files its build copies. Mounting them instead of copying them avoids an image per edit',
  build_images_removed: (notice) =>
    `[build] removed ${notice.count} build${notice.count === 1 ? '' : 's'} unused for ${notice.hours}h`,
  build_image_prune_unfinished: '[build] image prune did not finish; the next build goes on',
  build_image_prune_failed: '[build] image prune failed; build continues',
  build_slot_waiting:
    '[build] waiting for a machine slot: {notice.held} of {notice.capacity} CPUs held by other runs',
  build_image_reused:
    '[build] reused the {notice.service} image from an identical build (saved about {notice.saved}s)',
  build_identical_waiting: (notice) =>
    `[build] waiting for an identical build${notice.stack === null ? '' : ` by ${notice.stack}`} to finish`,
  build_image_rebuilt_same:
    '[build] the {notice.service} image was built again and came out the same: a file its build does not use changed. A .dockerignore that lets through only what the Dockerfile copies avoids this build',
  build_finished: '[build] built {notice.services} in {notice.seconds}s',

  debug_attaching: (notice) =>
    [
      `Attached to the terminal of ${notice.service}: a breakpoint prompt shows here when the code reaches one.`,
      ...(notice.address === null ? [] : [`An editor's debugger connects to ${notice.address}.`]),
      'Leave with Ctrl-P then Ctrl-Q; Ctrl-C goes to the service and may stop it.',
    ].join('\n'),

  deploy_tag_kept: 'Kept the deploy tag {notice.tag} in this checkout only; it is not pushed.',
  deploy_tag_pushing:
    'Pushing the deploy tag {notice.tag} to origin; approve the SSH key if your agent asks.',

  shard_run_started: (notice) =>
    shardHeader(
      String(notice.task),
      numbers(notice.shards),
      shardChoiceOf(notice),
      notice.memoryBytes as number | null,
    ),
  slot_waiting: (notice) =>
    `[${notice.label}] ${describeWait(
      { cpus: numbers(notice.heldCpus), memoryBytes: numbers(notice.heldMemoryBytes) },
      holdersOf(notice),
      { cpus: numbers(notice.capacityCpus), memoryBytes: numbers(notice.capacityMemoryBytes) },
      notice.capacityMemoryBytes !== null,
    )}`,
  slot_acquired: '[{notice.task}] got a machine slot after {notice.seconds}s',
  run_owner_not_accepting:
    '[{notice.task}] could not answer other Ace commands {notice.failures} times in a row and keeps trying; the task goes on, but until it answers `ace down` may not be able to cancel it',

  init_compose_files_ignored:
    'Also found {notice.files}: Compose reads only the first default name, and so does ace.yaml. Add them to compose.files if they belong.',
  init_compose_include_unread:
    'The Compose file includes other files: their services and ports are not in ace.yaml. Add them by hand.',
  init_services_with_profiles:
    'Left out because they have a profile: {notice.services}. Add the profile to compose.profiles to start them.',
  init_port_unsupported:
    '{notice.service} publishes {notice.port}, which Ace cannot reserve (a range or another protocol). Declare it by hand.',
  init_endpoint_unchosen:
    'No default endpoint: {notice.endpoints} all look like HTTP. Set defaults.endpoint for ace open.',
  init_volumes_not_seeded:
    'Not seeded: {notice.volumes}. A new workspace starts with them empty. To give it a copy of the ones in default, add seed: default to the volume in ace.yaml, or pass --seed all or --seed <volume> to ace init.',
  init_repository_missing:
    'This folder is not a Git repository, so ace up -w <name> is refused. Run git init and commit your files, or set workspaces.mode: directory in ace.yaml for a stack that runs only images.',
  init_environment_file_unignored: (notice) => {
    const files = notice.files as string[];

    return `Git does not ignore ${files.join(' and ')}: add ${files.length > 1 ? 'them' : 'it'} to .gitignore. A new workspace gets its own copy, and a copy Git does not ignore blocks ace workspace remove.`;
  },
  init_project_below_top:
    'This project is in {notice.projectPath} of the repository at {notice.top}. Its workspaces will be worktrees of the whole repository in {notice.folder}.',
  init_workspaces_folder_shared:
    'Another checkout of this project ({notice.checkout}) uses the workspaces folder {notice.folder}. Give this checkout its own with git config ace.workspacesRoot {notice.suggested}, or, where it is in no Git repository, with workspaces.root in its ace.yaml.',
  definition_files_copied: (notice) =>
    `Symbolic links were refused here, so workspace ${notice.workspace} holds copies of the project's definition files. They do not follow later changes to them.`,
  init_commit_needed: (notice) =>
    `Commit ${(notice.files as string[]).join(' and ')} before ace up -w <name>: a new workspace is a worktree of the commit you are on and holds only what is committed. Commit ace.yaml too, so each branch carries its own.`,
};

export function renderNotice(notice: Notice): string {
  const line = notices[`${notice.id}:${notice.reason}`] ?? notices[notice.id];

  // A guard test keeps every identifier the code emits in the dictionary.
  if (line === undefined) {
    return notice.id;
  }

  return typeof line === 'function' ? line(notice) : fillTemplate(line, 'notice', notice);
}
