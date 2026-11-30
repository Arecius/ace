import type { ImportOutput } from '@/volumes/operations/import.ts';
import { describeVariant, type StackVariant, variantActive } from '@/stacks/variants.ts';
import type { RejectionError } from '@/core/operation.ts';
import type { Envelope } from '@/cli/output.ts';
import { plainStyle, type Style, visibleLength } from '@/cli/style.ts';
import { shellQuote } from '@/infrastructure/process.ts';
import type { HelpWarning } from '@/deploys/lib/opsChecks.ts';
import type { Parallel } from '@/projects/schemas.ts';
import type { ShardResult, ShardRun } from '@/tasks/shards.ts';
import type { SlotsOutput } from '@/slots/operations/list.ts';
import type { PruneImagesOutput } from '@/stacks/operations/pruneImages.ts';
import type { PruneOutput } from '@/workspaces/operations/prune.ts';

// What a person reads when they run a command without --json: a few plain lines per command.
// The envelope stays the contract for scripts and agents (`--json`); this view drops ids and
// fields that only matter to a program.

type Data = Record<string, unknown>;
type Service = { service: string; state: string; exitCode?: number | null };

type Doctor = {
  tools: Record<
    string,
    { available: boolean; version: string | null; message: string | RejectionError | null }
  >;
  project: null | {
    id: string | null;
    manifest: { valid: boolean; error: RejectionError | null };
    workspaces: { name: string; path: string; isolation: 'ok' | RejectionError[] }[];
    orphans: {
      composeProject: string;
      containers: number;
      command: string;
      volumes: string[];
      deleteDataCommand: string | null;
    }[];
    ownerUnknown: {
      composeProject: string;
      volumes: string[];
      networks: string[];
      measured: string | null;
    }[];
    invalidMarkers: { folder: string; error: RejectionError }[];
    workspacesRefusal?: RejectionError;
    helpWarnings: HelpWarning[];
    parallelTasks: { task: string; parallel: Parallel }[];
  };
};

export type DeployPlan = {
  environment: string;
  ref: string;
  commit: string | null;
  version: string | null;
  command: string[] | null;
  environmentFiles: string[];
  environmentVariables: string[];
  timeoutSeconds: number | null;
  tagPrefix: string;
  tags?: 'push' | 'local' | 'off';
  checks: { name: string; error: RejectionError | null; note?: string }[];
  changes: string[];
};

export type OpsPlan = {
  environment: string;
  task: string;
  command: string[];
  summary: string | null;
  readOnly: boolean;
  environmentFiles: string[];
  environmentVariables: string[];
  timeoutSeconds: number;
  asks: boolean;
  wouldRefuse: RejectionError | null;
};

// An error as a person reads it in a line of a report: its identifier, then what it is about.
// Free text is said as it is.
function errorText(error: string | RejectionError | null): string {
  if (error === null || typeof error === 'string') {
    return error ?? '';
  }

  const { id, ...parameters } = error;

  return [id, ...Object.values(parameters)].join(':');
}

// Why a volume cannot be copied, in the words a person reads in the import plan. The full
// explanation of each identifier is what a refused import prints.
const volumeProblemText: Record<string, string> = {
  volume_source_missing: 'no old volume matches this one',
  volume_copy_image_missing: 'the service image is not on this machine',
  volume_in_use: 'a container uses it',
  volume_not_empty: 'the workspace volume already holds other data',
  disk_space_insufficient: 'not enough free disk',
};

function volumeProblem(error: RejectionError): string {
  return volumeProblemText[error.id] ?? errorText(error);
}

// Columns padded to the widest cell as the terminal shows it; each row starts with two spaces.
function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => visibleLength(row[column]))),
  );

  const padded = (cell: string, column: number) =>
    cell + ' '.repeat(widths![column] - visibleLength(cell));

  return rows.map((row) => `  ${row.map(padded).join('  ')}`.trimEnd());
}

function list(items: string[]): string {
  return items.length ? items.join(', ') : 'none';
}

// A parallel block in one line: `shards auto (max 6), 0.5 cpus and 1g memory each, setup test:db`.
function describeParallel({ shards, max, cpus, memory, shardSetup, shardTeardown }: Parallel) {
  const count = shards === 'auto' ? `shards auto (max ${max})` : `shards ${shards}`;
  const budget = `${cpus} ${cpus === 1 ? 'cpu' : 'cpus'}${memory ? ` and ${memory} memory` : ''}`;

  return [
    count,
    `${budget} each`,
    shardSetup ? `setup ${shardSetup}` : '',
    shardTeardown ? `teardown ${shardTeardown}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

// `41s`, `1m02s`, `2h05m`.
function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);

  if (seconds < 60) {
    return `${seconds}s`;
  }

  const pad = (value: number) => String(value).padStart(2, '0');

  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m${pad(seconds % 60)}s`;
  }

  return `${Math.floor(seconds / 3600)}h${pad(Math.floor(seconds / 60) % 60)}m`;
}

const shardResultLabels: Record<ShardResult['result'], string> = {
  ok: 'ok',
  failed: 'failed',
  cancelled: 'cancelled',
  timed_out: 'timed out',
  setup_failed: 'setup failed',
  teardown_failed: 'teardown failed',
};

// Why a shard did not pass, for the total line: `exit 1`, `timed out`, `setup failed`.
function shardFailure({ result, exitCode, errors }: ShardResult): string {
  if (result !== 'failed') {
    return shardResultLabels[result];
  }

  if (exitCode !== null) {
    return `exit ${exitCode}`;
  }

  return errors.some(({ id }) => id === 'operation_timeout') ? 'timed out' : 'failed';
}

// A row per shard, then `test failed: shard 4/6 (exit 1). 1m07s total`.
export function renderShardRun(run: ShardRun, style: Style = plainStyle): string[] {
  if (run.notStarted) {
    return [
      `${style.bold(run.task)} ${style.bad(
        'failed',
      )}: no shard started, because dependsOn task ${run.notStarted.task} failed.`,
    ];
  }

  const tag = (shard: number) => `${shard}/${run.count}`;

  const rows = run.results.map((entry) => [
    tag(entry.shard),
    entry.result === 'ok'
      ? style.good(shardResultLabels.ok)
      : style.bad(shardResultLabels[entry.result]),
    entry.exitCode === null ? '-' : String(entry.exitCode),
    formatDuration(entry.durationMs),
    formatDuration(entry.slotWaitMs),
  ]);

  const failed = run.results.filter(({ result }) => result !== 'ok');
  const total = `${formatDuration(run.durationMs)} total`;

  const outcome = failed.length
    ? `${style.bold(run.task)} ${style.bad('failed')}: ${failed
        .map((entry) => `shard ${tag(entry.shard)} (${shardFailure(entry)})`)
        .join(', ')}. ${total}`
    : `${style.bold(run.task)} ${style.good('ok')}: ${run.count} ${
        run.count === 1 ? 'shard' : 'shards'
      }. ${total}`;

  return [
    ...table([['shard', 'result', 'exit', 'time', 'slot wait'].map(style.dim), ...rows]),
    outcome,
  ];
}

const stateLabels: Record<string, string> = {
  absent: 'not created',
  unverified: 'running (no health check)',
};

// Up and well: green. On its way or unknown: yellow. Failed: red. Not there or stopped cleanly:
// dim.
function paintState(state: string, exitCode: number | null | undefined, style: Style): string {
  if (state === 'exited' && exitCode) {
    return style.bad(`exited (code ${exitCode})`);
  }

  const label = stateLabels[state] ?? state;

  if (['running', 'healthy', 'ready'].includes(state)) {
    return style.good(label);
  }

  if (['unhealthy', 'dead'].includes(state)) {
    return style.bad(label);
  }

  if (['exited', 'absent', 'stopped', 'none'].includes(state)) {
    return style.dim(label);
  }

  return style.pending(label);
}

// What `ace plan deploy` would do. The variables are names only: their values are never shown.
const tagPlaces = {
  push: 'pushed to origin',
  local: 'kept in this checkout (tags: local)',
};

function planTag(plan: DeployPlan): string {
  return plan.tags === 'off'
    ? 'none (tags: off)'
    : `${plan.tagPrefix}<start time>-<result>, ${tagPlaces[plan.tags ?? 'push']}`;
}

export function renderDeployPlan(plan: DeployPlan, style: Style): string[] {
  const { command, commit, version, environment, ref, environmentFiles } = plan;
  const none = style.dim('none');
  const names = (items: string[]) => (items.length ? items.join(', ') : none);

  const rows = [
    [style.dim('commit'), commit ? `${commit.slice(0, 12)} (${version})` : style.bad('unresolved')],
    [style.dim('files'), names(environmentFiles)],
    [style.dim('variables'), names(plan.environmentVariables)],
    [style.dim('timeout'), plan.timeoutSeconds === null ? none : `${plan.timeoutSeconds}s`],
    [style.dim('tag'), planTag(plan)],
  ];

  return [
    `ace deploy ${style.bold(environment)} ${style.bold(ref)} would run: ${
      command ? style.action(command.map(shellQuote).join(' ')) : none
    }`,
    ...table(rows),
    `Checks, ${style.pending('as of the last fetch')} (a plan fetches nothing):`,
    ...table(
      plan.checks.map(({ name, error, note }) => {
        if (note) {
          return [style.pending('?'), `${name}: ${style.pending(note)}`];
        }

        return error ? [style.bad('✗'), style.bad(name)] : [style.good('✓'), name];
      }),
    ),
    ...plan.changes.map((change) => `    ${style.dim(change)}`),
  ];
}

// What `ace plan ops` shows. The variables are names only: their values are never shown.
export function renderOpsPlan(plan: OpsPlan, style: Style): string[] {
  const { command, environment, task, summary, environmentFiles } = plan;
  const none = style.dim('none');
  const names = (items: string[]) => (items.length ? items.join(', ') : none);
  const asking = plan.asks ? 'asks first' : 'does not ask';

  const confirmation = plan.wouldRefuse
    ? `would be refused: ${plan.wouldRefuse.id}, pass --yes`
    : asking;

  return [
    `ace ops ${style.bold(environment)} ${style.bold(task)} would run: ${style.action(
      command.map(shellQuote).join(' '),
    )}`,
    ...table([
      [style.dim('summary'), summary ?? none],
      [style.dim('read-only'), plan.readOnly ? 'yes' : 'no'],
      [style.dim('files'), names(environmentFiles)],
      [style.dim('variables'), names(plan.environmentVariables)],
      [style.dim('timeout'), `${plan.timeoutSeconds}s`],
      [style.dim('confirm'), confirmation],
    ]),
  ];
}

const deployResultStyles: Record<string, 'good' | 'bad' | 'pending'> = {
  succeeded: 'good',
  failed: 'bad',
  timed_out: 'bad',
  cancelled: 'pending',
};

type DeployEntry = {
  startedAt: string;
  environment: string;
  result: string;
  commit: string;
  version: string | null;
};

type DeployHistory = {
  deploys: DeployEntry[];
  skipped: number;
  // Deploys whose tag push failed, with the command that pushes the tag.
  pending?: (DeployEntry & { push: string })[];
};

// What `ace deploys` shows, read from origin.
function deployRows(deploys: DeployHistory['deploys'], style: Style): string[] {
  return table(
    deploys.map(({ startedAt, environment, result, commit, version }) => [
      style.dim(startedAt.replace('T', ' ')),
      style.bold(environment),
      style[deployResultStyles[result]](result),
      style.dim(commit.slice(0, 12)),
      version ?? '',
    ]),
  );
}

// The deploys whose tag push failed, each with the command that pushes its tag.
export function renderPendingDeploys(
  pending: NonNullable<DeployHistory['pending']>,
  style: Style,
): string[] {
  if (!pending.length) {
    return [];
  }

  const rows = deployRows(pending, style);

  return [
    style.pending('Not on origin yet, recorded here:'),
    ...pending.flatMap((entry, index) => [rows[index], `  ${style.action(entry.push)}`]),
  ];
}

export function renderDeployHistory(
  { deploys, skipped, pending }: DeployHistory,
  style: Style,
): string[] {
  const tags = skipped === 1 ? 'tag' : 'tags';

  return [
    ...(deploys.length ? deployRows(deploys, style) : ['No deploys on origin.']),
    ...(skipped
      ? [style.pending(`Skipped ${skipped} ${tags} under deploy/ Ace cannot read.`)]
      : []),
    ...renderPendingDeploys(pending ?? [], style),
  ];
}

function createViews(envelope: Envelope, style: Style) {
  const data = (envelope.result.success ? envelope.result.data : {}) as Data;

  const title = () =>
    style.bold([envelope.projectId, envelope.workspace].filter(Boolean).join(' · '));

  const services = (entries: Service[]) =>
    entries.length
      ? table(
          entries.map(({ service, state, exitCode }) => [
            service,
            paintState(state, exitCode, style),
          ]),
        )
      : [];

  const names = (items: string[]) => (items.length ? items.join(', ') : style.dim('none'));

  function up(): string[] {
    if (data.alreadyRunning) {
      const running = (data.services as string[]).join(', ');

      return [
        `${title()} is already ${style.good(
          'up',
        )} (services: ${running}). Nothing was started and no setup or startup task ran; ${style.action(
          'ace restart',
        )} restarts it.`,
      ];
    }

    const report = envelope.report as {
      setup?: { cloned: string[]; environmentFiles: string[] };
      startupTasks?: string[];
    };

    const lines = [`${title()} is ${style.good('up')}`, ...services(data.services as Service[])];

    if (data.created) {
      lines.unshift(`Created workspace ${style.bold(String(data.workspaceName))}.`);
    }

    if (report.setup?.cloned.length) {
      lines.push(`Cloned: ${list(report.setup.cloned)}`);
    }

    if (report.setup?.environmentFiles.length) {
      lines.push(`Copied: ${style.dim(list(report.setup.environmentFiles))}`);
    }

    if (report.startupTasks?.length) {
      lines.push(`Startup tasks: ${list(report.startupTasks)}`);
    }

    return lines;
  }

  function planUp(): string[] {
    const ports = data.ports as { key: string; port: number }[];
    const setup = data.setup as { repositories: string[]; environmentFiles: string[] };

    return [
      `ace up would start: ${style.bold(list(data.runtime as string[]))}`,
      ...table([
        [style.dim('ports'), names(ports.map(({ key, port }) => `${key} → ${port}`))],
        [style.dim('builds'), names(data.builds as string[])],
        [style.dim('clone'), names(setup.repositories)],
        [style.dim('copy'), names(setup.environmentFiles)],
      ]),
    ];
  }

  function planTask(): string[] {
    type Step = {
      id: string;
      service: string;
      mode: string;
      argv: string[];
      parallel?: Parallel | null;
    };

    const planned = data.tasks as Step[];
    const requested = planned.at(-1)?.id;

    const where = ({ mode, service, argv }: Step) =>
      `${mode === 'exec' ? 'exec in' : 'run in'} ${service}: ${style.action(
        argv.map(shellQuote).join(' '),
      )}`;

    // What runs before and after each shard of the requested task.
    const shardSteps = (
      [
        ['shard setup', data.shardSetup],
        ['shard teardown', data.shardTeardown],
      ] as [string, Step | null | undefined][]
    ).flatMap(([label, step]) => (step ? [`  ${style.dim(`${label}:`)} ${where(step)}`] : []));

    const lines = planned.flatMap((step) => {
      const line = `${style.bold(step.id)}: ${where(step)}`;

      if (!step.parallel) {
        return [line];
      }

      return [
        line,
        `  ${style.dim('parallel:')} ${describeParallel(step.parallel)}`,
        ...(step.id === requested ? shardSteps : []),
      ];
    });

    if ((data.builds as string[]).length) {
      lines.push(`Builds first: ${list(data.builds as string[])}`);
    }

    return lines;
  }

  function tasks(): string[] {
    const entries = data as unknown as Data[];

    if (!entries.length) {
      return ['No tasks declared in ace.yaml.'];
    }

    const details = ({ mode, interactive, script }: Data) =>
      [
        script ? `script ${script}` : '',
        mode === 'exec' ? 'exec' : '',
        interactive ? 'interactive' : '',
      ]
        .filter(Boolean)
        .join(', ');

    return [
      `Tasks (${style.action('ace run <task>')}):`,
      ...table(
        entries.map((entry) => [style.action(String(entry.name)), style.dim(details(entry))]),
      ),
    ];
  }

  function opsList(): string[] {
    const { environments } = data as unknown as {
      environments: {
        name: string;
        tasks: { name: string; readOnly: boolean; summary: string | null }[];
      }[];
    };

    if (!environments.length) {
      return ['No environments declared under deploy in ace.yaml.'];
    }

    return environments.flatMap(({ name, tasks: declared }) => [
      style.bold(name),
      ...(declared.length
        ? table(
            declared.map((task) => [
              style.action(task.name),
              style.dim(task.readOnly ? 'read-only' : ''),
              task.summary ?? '',
            ]),
          )
        : [style.dim('  no ops tasks')]),
    ]);
  }

  // One header prints as it is; two need to say whose each one is.
  function scriptHelp(): string[] {
    const entries = data.help as { script: string | null; text: string | null }[];
    const named = entries.length > 1;

    if (!entries.length) {
      return [`${data.environment} runs an argv command, so it has no script to read.`];
    }

    return entries.flatMap(({ script, text }, index) => [
      ...(index ? [''] : []),
      ...(named ? [style.dim(String(script))] : []),
      text ??
        style.dim(
          script === null
            ? `${data.task} has no help. Give it a summary: <one line> in ace.yaml.`
            : `${script} has no help. Start the comment block after the shebang with # ace: <one-line summary>.`,
        ),
    ]);
  }

  function workspaces(): string[] {
    return table(
      (data as unknown as Data[]).map(({ name, stack, path }) => [
        style.bold(String(name)),
        paintState(String(stack), null, style),
        style.dim(String(path)),
      ]),
    );
  }

  function remove(): string[] {
    const branches = data.branchesLeft as { repository: string; branch: string }[];
    const volumes = data.volumes as string[];

    const lines = [`Removed workspace ${style.bold(String(data.name))}.`];

    if (volumes.length) {
      lines.push(`Deleted volumes: ${list(volumes)}`);
    }

    const notRemoved = (data.volumesNotRemoved as string[] | undefined) ?? [];

    if (notRemoved.length) {
      lines.push(`${style.pending('Volumes not removed:')} ${list(notRemoved)}`);
    }

    for (const { repository, branch } of branches) {
      lines.push(`Kept branch ${style.bold(branch)} in ${repository}.`);
    }

    return lines;
  }

  function pruned(): string[] {
    const { stacks, skipped = [], onlyVolumes = [] } = data as unknown as PruneOutput;

    if (!stacks.length && !skipped.length && !onlyVolumes.length) {
      return ['Nothing to prune.'];
    }

    const notes = skipped.map(
      (composeProject) =>
        `${style.pending('Left alone, it changed since the listing:')} ${composeProject}`,
    );

    const notRemoved = (data.volumesNotRemoved as string[] | undefined) ?? [];

    const removed = stacks.flatMap(
      ({ composeProject, containers, networks, volumes, keptVolumes = [], images }) => {
        const parts = [
          containers.length ? `${containers.length} container(s)` : '',
          networks.length ? `${networks.length} network(s)` : '',
          volumes.length ? `volumes ${list(volumes)}` : '',
          images.length ? `images ${list(images)}` : '',
        ].filter(Boolean);

        return [
          `Removed ${style.bold(composeProject)}: ${style.dim(parts.join(', '))}`,
          ...(keptVolumes.length
            ? [`  Kept volumes ${list(keptVolumes)}; ace workspace prune --volumes removes them.`]
            : []),
        ];
      },
    );

    return [
      ...(stacks.length ? [] : ['Nothing to prune.']),
      ...removed,
      ...onlyVolumes.map(
        ({ composeProject, volumes }) =>
          `${style.pending('Only volumes, kept:')} ${composeProject} (${list(volumes)}); use --volumes to remove them.`,
      ),
      ...notes,
      ...(notRemoved.length
        ? [`${style.pending('Volumes not removed:')} ${list(notRemoved)}`]
        : []),
    ];
  }

  function down(): string[] {
    const preserved = data.preservedVolumes as string[];
    const missing = data.missingVolumes as string[];
    const deleted = (data.deletedVolumes as string[] | undefined) ?? [];

    const lines = [`${title()} is ${style.dim('down')}`];

    if (deleted.length) {
      lines.push(`Deleted volumes: ${style.dim(list(deleted))}`);
    }

    const notRemoved = (data.volumesNotRemoved as string[] | undefined) ?? [];

    if (notRemoved.length) {
      lines.push(`${style.pending('Volumes not removed:')} ${list(notRemoved)}`);
    }

    if (preserved.length) {
      lines.push(`Kept volumes: ${style.dim(list(preserved))}`);
    }

    if (missing.length) {
      lines.push(`${style.pending('Volumes not found:')} ${list(missing)}`);
    }

    return lines;
  }

  function doctor(): string[] {
    const { tools, project } = data as unknown as Doctor;

    const lines = [
      style.bold('Tools'),
      ...table(
        Object.entries(tools).map(([name, tool]) => [
          name,
          tool.available
            ? style.good(tool.version?.replace(/^git version /, '') ?? 'available')
            : style.bad(`missing: ${errorText(tool.message)}`.trim()),
        ]),
      ),
    ];

    if (!project) {
      return [...lines, style.dim('Not inside a project.')];
    }

    const manifest = project.manifest.valid
      ? style.good('valid')
      : style.bad(`invalid: ${errorText(project.manifest.error)}`);

    lines.push(style.bold(`Project ${project.id ?? '(unknown)'}`), `  ace.yaml: ${manifest}`);

    if (project.workspaces.length) {
      lines.push(
        style.bold('Workspaces'),
        ...table(
          project.workspaces.map(({ name, isolation, path }) => [
            name,
            isolation === 'ok' ? style.good('ok') : style.bad(isolation.map(errorText).join(', ')),
            style.dim(path),
          ]),
        ),
      );
    }

    for (const orphan of project.orphans) {
      const heading = style.pending('Stack without a workspace folder:');

      lines.push(
        `${heading} ${orphan.composeProject} (${orphan.containers} containers)`,
        `  remove it: ${style.action(orphan.command)}`,
      );

      if (orphan.volumes.length) {
        lines.push(`  its volumes: ${list(orphan.volumes)}`);
      }

      if (orphan.deleteDataCommand) {
        lines.push(`  delete their data: ${style.bad(orphan.deleteDataCommand)}`);
      }
    }

    for (const stack of project.ownerUnknown) {
      const heading = style.pending('Stack whose owner is unknown:');

      const held = [
        stack.volumes.length ? `volumes ${list(stack.volumes)}` : '',
        stack.networks.length ? `networks ${list(stack.networks)}` : '',
      ].filter(Boolean);

      lines.push(
        `${heading} ${stack.composeProject} (${held.join(', ')})`,
        `  ${style.dim(
          stack.measured
            ? `Created on ${stack.measured.slice(0, 10)} UTC (newest of these) and no container uses it. Ace cannot tell whose it is.`
            : 'Docker gave no creation date, and no container uses it. Ace cannot tell whose it is.',
        )}`,
      );

      lines.push(
        `  remove it with: ${style.action(`ace workspace prune${stack.volumes.length ? ' --volumes' : ''}`)}`,
      );
    }

    if (project.parallelTasks?.length) {
      lines.push(
        style.bold('Parallel tasks'),
        ...table(
          project.parallelTasks.map(({ task, parallel }) => [task, describeParallel(parallel)]),
        ),
      );
    }

    if (project.workspacesRefusal) {
      lines.push(
        `${style.bad('Workspaces could not be listed:')} ${errorText(project.workspacesRefusal)}; stacks without a workspace were not looked for`,
      );
    }

    for (const marker of project.invalidMarkers) {
      lines.push(
        `${style.bad('Bad workspace marker')} in ${marker.folder}: ${errorText(marker.error)}`,
      );
    }

    for (const { environment, task, script, problem } of project.helpWarnings) {
      const said = {
        no_help: `${script} has no help header`,
        unreadable: `${script} cannot be read`,
        no_summary: `${environment} ${task} has no summary`,
      }[problem];

      lines.push(`${style.pending('Warning:')} ${said}`);
    }

    return lines;
  }

  function slots(): string[] {
    const { capacity, held, holders } = data as unknown as SlotsOutput;
    const cpus = (value: number) => String(Math.round(value * 1000) / 1000);
    const of = capacity ? ` of ${cpus(capacity.cpus)}` : '';

    const heading = `${style.bold('Machine slots')}: ${cpus(held.cpus)}${of} CPUs held${
      capacity ? '' : style.dim(' (Docker did not say its CPUs)')
    }`;

    if (!holders.length) {
      return [heading, style.dim('  Nothing holds a slot.')];
    }

    const rows = holders.map(({ owner, pid, cpus: holding, memoryBytes }) => [
      owner ? `${owner.stack}/${owner.task}` : style.dim('unknown run'),
      owner?.shard === undefined ? '' : `shard ${owner.shard}/${owner.shards}`,
      `${cpus(holding)} ${holding === 1 ? 'CPU' : 'CPUs'}`,
      memoryBytes ? `${Math.round(memoryBytes / 1024 ** 2)}m` : '',
      pid === null ? '' : style.dim(`pid ${pid}`),
    ]);

    // A column no holder fills (no shards, no memory) is left out.
    const filled = rows[0].map((_, column) => rows.some((row) => row[column] !== ''));

    return [heading, ...table(rows.map((row) => row.filter((_, column) => filled[column])))];
  }

  function imagesPruned(): string[] {
    const { removed, freedBytes, dryRun, decisions } = data as unknown as PruneImagesOutput;

    return [
      dryRun
        ? 'Image prune dry run (nothing removed).'
        : `Removed tags from ${removed.length} images (${freedBytes} bytes freed).`,
      ...decisions.map(
        ({ id, tags, decision, reason, sizeBytes, command }) =>
          `  ${decision} ${id} ${sizeBytes} bytes ${reason}: ${tags.join(', ')}${command ? `\n    Manual review: ${command}` : ''}`,
      ),
    ];
  }

  function volumesImported(): string[] {
    const {
      volumes,
      unmatched,
      applied,
      copied,
      removed,
      notRemoved,
      keptSources,
      problems,
      neededKb,
      freeKb,
    } = data as unknown as ImportOutput;

    const megabytes = (kb: number | null) => (kb === null ? '' : `${Math.ceil(kb / 1024)} MB`);

    const state = (volume: ImportOutput['volumes'][number]) => {
      if (removed.includes(volume.source ?? '')) {
        return style.good('moved');
      }

      if (notRemoved.includes(volume.source ?? '')) {
        return style.pending('copied, old volume not deleted');
      }

      if (keptSources.includes(volume.source ?? '')) {
        return style.pending('already copied, old volume kept (not checked by this run)');
      }

      if (copied.includes(volume.target)) {
        return style.good('copied');
      }

      if (volume.imported) {
        return style.dim('already copied');
      }

      if (volume.problem) {
        return style.bad(volumeProblem(volume.problem));
      }

      return applied ? '' : style.dim('would copy');
    };

    return [
      style.bold(applied ? 'Volumes imported' : 'Volume import plan (nothing copied)'),
      ...table(
        volumes.map((volume) => [
          volume.source ?? style.dim('(no source)'),
          '->',
          volume.target,
          megabytes(volume.usedKb),
          state(volume),
        ]),
      ),
      ...(unmatched.length ? [style.dim(`Not taken by any volume: ${unmatched.join(', ')}`)] : []),
      ...(applied ? [] : [style.dim(`Needs ${megabytes(neededKb)}, free ${megabytes(freeKb)}.`)]),
      ...(!applied && problems.length
        ? [style.bad(`Refused: ${problems.map(volumeProblem).join(', ')}`)]
        : []),
    ];
  }

  function skill(): string[] {
    const destinations = data.destinations as { agent: string; path: string; status: string }[];

    return [
      style.bold('Ace skill'),
      ...table(
        destinations.map(({ agent, path, status }) => [
          agent,
          status === 'unchanged' ? style.dim(status) : style.good(status),
          style.dim(path),
        ]),
      ),
    ];
  }

  function created(): string[] {
    const name = style.bold(String(data.name));
    const folder = style.dim(String(data.workspaceRoot));

    return [
      data.created
        ? `Created workspace ${name} at ${folder}`
        : `Workspace ${name} already exists at ${folder}`,
    ];
  }

  // Commands whose own output is the result (task, exec, logs, a foreground start) print nothing
  // more on success, so their output can be piped as is.
  const views: Record<string, () => string[]> = {
    'Workspaces.Up': up,
    'Stacks.Status': () => {
      const variant = data.variant as StackVariant | undefined;

      return [
        title(),
        ...(variant && variantActive(variant)
          ? [`${style.dim('variant')} ${describeVariant(variant)}`]
          : []),
        ...services(data.services as Service[]),
      ];
    },
    'Stacks.Plan': planUp,
    'Stacks.Restart': () => [`Restarted ${list(data.services as string[])}.`],
    'Stacks.Stop': () => [`Stopped ${list(data.services as string[])}.`],
    'Stacks.Down': down,
    'Stacks.Open': () => [`Opened ${style.action(String(data.url))}`],
    'Stacks.Logs': () => (data.truncated ? [style.pending('(output cut at the size limit)')] : []),
    'Stacks.Start': () => [],
    // A task that ran once prints nothing more than its own output; shards end with a summary.
    'Tasks.Run': () => (data.shards ? renderShardRun(data.shards as ShardRun, style) : []),
    'Tasks.Exec': () => [],
    'Tasks.List': tasks,
    'Tasks.Plan': planTask,
    'Deploys.Run': () => [],
    'Deploys.Plan': () => renderDeployPlan(data as unknown as DeployPlan, style),
    // A status script runs after the history, which is printed first for that reason.
    'Deploys.List': () =>
      data.status ? [] : renderDeployHistory(data as unknown as DeployHistory, style),
    'Deploys.Help': scriptHelp,
    'Ops.List': opsList,
    'Ops.Plan': () => renderOpsPlan(data as unknown as OpsPlan, style),
    'Ops.Run': () => [],
    'Stacks.Compose': () => [],
    'Ops.Help': scriptHelp,
    'Workspaces.List': workspaces,
    'Workspaces.Create': created,
    'Workspaces.Remove': remove,
    'Workspaces.Prune': pruned,
    'Diagnostics.Doctor': doctor,
    'Skills.Install': skill,
    'Slots.List': slots,
    'Stacks.PruneImages': imagesPruned,
    'Volumes.Import': volumesImported,
  };

  return { data, views };
}

// Fallback for a result without its own view: indented `key: value` lines.
function plain(value: unknown, style: Style, indent = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) =>
      item !== null && typeof item === 'object'
        ? plain(item, style, `${indent}  `).map((line, index) =>
            index === 0 ? `${indent}- ${line.trimStart()}` : line,
          )
        : [`${indent}- ${item}`],
    );
  }

  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) =>
      item !== null && typeof item === 'object'
        ? [`${indent}${style.dim(`${key}:`)}`, ...plain(item, style, `${indent}  `)]
        : [`${indent}${style.dim(`${key}:`)} ${item}`],
    );
  }

  return [`${indent}${value}`];
}

export function renderHuman(envelope: Envelope, style: Style = plainStyle): string {
  if (!envelope.result.success) {
    return '';
  }

  const { data, views } = createViews(envelope, style);
  const lines = views[envelope.operation]?.() ?? plain(data, style);

  return lines.length ? `${lines.join('\n')}\n` : '';
}
