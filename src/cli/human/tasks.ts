import type { Parallel } from '@/projects/schemas.ts';
import type { ShardResult, ShardRun } from '@/tasks/shards.ts';
import type { SlotsOutput } from '@/slots/operations/list.ts';
import { shellQuote } from '@/infrastructure/process/request.ts';
import { plainStyle, type Style } from '@/cli/style.ts';
import { type Data, describeParallel, list, table, type View } from '@/cli/human/shared.ts';

// `41s`, `1m02s`, `2h05m`.
function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);

  if (seconds < 60) {
    return `${seconds}s`;
  }

  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m${twoDigits(seconds % 60)}s`;
  }

  return `${Math.floor(seconds / 3600)}h${twoDigits(Math.floor(seconds / 60) % 60)}m`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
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

function shardTag(shard: number, count: number | null): string {
  return `${shard}/${count}`;
}

function shardRow(entry: ShardResult, style: Style): string[] {
  return [
    entry.result === 'ok'
      ? style.good(shardResultLabels.ok)
      : style.bad(shardResultLabels[entry.result]),
    entry.exitCode === null ? '-' : String(entry.exitCode),
    formatDuration(entry.durationMs),
    formatDuration(entry.slotWaitMs),
  ];
}

// `test failed: shard 4/6 (exit 1). 1m07s total`.
function shardOutcome(run: ShardRun, style: Style): string {
  const failed = run.results.filter(({ result }) => result !== 'ok');
  const total = `${formatDuration(run.durationMs)} total`;

  if (!failed.length) {
    const shards = run.count === 1 ? 'shard' : 'shards';

    return `${style.bold(run.task)} ${style.good('ok')}: ${run.count} ${shards}. ${total}`;
  }

  const reasons = failed.map(
    (entry) => `shard ${shardTag(entry.shard, run.count)} (${shardFailure(entry)})`,
  );

  return `${style.bold(run.task)} ${style.bad('failed')}: ${reasons.join(', ')}. ${total}`;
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

  const rows = run.results.map((entry) => [
    shardTag(entry.shard, run.count),
    ...shardRow(entry, style),
  ]);

  return [
    ...table([['shard', 'result', 'exit', 'time', 'slot wait'].map(style.dim), ...rows]),
    shardOutcome(run, style),
  ];
}

type Step = {
  id: string;
  service: string;
  mode: string;
  argv: string[];
  mounts?: { path: string; readOnly: boolean }[];
  parallel?: Parallel | null;
};

function describeStep(step: Step, style: Style): string {
  const { mode, service, argv, mounts = [] } = step;

  const mounted = mounts.map(
    ({ path, readOnly }) => `, mounting ${path}${readOnly ? ' read-only' : ''}`,
  );

  return `${mode === 'exec' ? 'exec in' : 'run in'} ${service}: ${style.action(
    argv.map(shellQuote).join(' '),
  )}${mounted.join('')}`;
}

// What runs before and after each shard of the requested task.
function shardStepLines(data: Data, style: Style): string[] {
  const steps = [
    ['shard setup', data.shardSetup],
    ['shard teardown', data.shardTeardown],
  ] as [string, Step | null | undefined][];

  return steps.flatMap(([label, step]) =>
    step ? [`  ${style.dim(`${label}:`)} ${describeStep(step, style)}`] : [],
  );
}

// A step and, when it runs in shards, how; the requested task adds what runs around each shard.
function planStepLines(
  step: Step,
  requested: string | undefined,
  shardSteps: string[],
  style: Style,
) {
  const line = `${style.bold(step.id)}: ${describeStep(step, style)}`;

  if (!step.parallel) {
    return [line];
  }

  return [
    line,
    `  ${style.dim('parallel:')} ${describeParallel(step.parallel)}`,
    ...(step.id === requested ? shardSteps : []),
  ];
}

export function renderPlanTask(view: View): string[] {
  const { data, style } = view;
  const planned = data.tasks as Step[];
  const requested = planned.at(-1)?.id;
  const shardSteps = shardStepLines(data, style);

  const lines = planned.flatMap((step) => planStepLines(step, requested, shardSteps, style));

  if ((data.builds as string[]).length) {
    lines.push(`Builds first: ${list(data.builds as string[])}`);
  }

  return lines;
}

// What a declared task says about itself: its script, `exec` and `interactive`.
function taskDetails({ mode, interactive, script }: Data): string {
  return [
    script ? `script ${script}` : '',
    mode === 'exec' ? 'exec' : '',
    interactive ? 'interactive' : '',
  ]
    .filter(Boolean)
    .join(', ');
}

export function renderTaskList(view: View): string[] {
  const { data, style } = view;
  const entries = data as unknown as Data[];

  if (!entries.length) {
    return ['No tasks declared in ace.yaml.'];
  }

  return [
    `Tasks (${style.action('ace run <task>')}):`,
    ...table(
      entries.map((entry) => [style.action(String(entry.name)), style.dim(taskDetails(entry))]),
    ),
  ];
}

function formatCpus(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

// The columns of a holder's row: who, which shard, its CPUs, its memory and its process.
function holderRow(holder: SlotsOutput['holders'][number], style: Style): string[] {
  const { owner, pid, cpus, memoryBytes } = holder;

  return [
    owner ? `${owner.stack}/${owner.task}` : style.dim('unknown run'),
    owner?.shard === undefined ? '' : `shard ${owner.shard}/${owner.shards}`,
    `${formatCpus(cpus)} ${cpus === 1 ? 'CPU' : 'CPUs'}`,
    memoryBytes ? `${Math.round(memoryBytes / 1024 ** 2)}m` : '',
    pid === null ? '' : style.dim(`pid ${pid}`),
  ];
}

export function renderSlots(view: View): string[] {
  const { data, style } = view;
  const { capacity, held, holders } = data as unknown as SlotsOutput;
  const of = capacity ? ` of ${formatCpus(capacity.cpus)}` : '';

  const heading = `${style.bold('Machine slots')}: ${formatCpus(held.cpus)}${of} CPUs held${
    capacity ? '' : style.dim(' (Docker did not say its CPUs)')
  }`;

  if (!holders.length) {
    return [heading, style.dim('  Nothing holds a slot.')];
  }

  const rows = holders.map((holder) => holderRow(holder, style));

  // A column no holder fills (no shards, no memory) is left out.
  const filled = rows[0].map((_, column) => rows.some((row) => row[column] !== ''));

  return [heading, ...table(rows.map((row) => row.filter((_, column) => filled[column])))];
}
