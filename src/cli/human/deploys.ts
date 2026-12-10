import type { RejectionError } from '@/core/operation.ts';
import type { Style } from '@/cli/style.ts';
import { shellQuote } from '@/infrastructure/process/request.ts';
import { names, table, type View } from '@/cli/human/shared.ts';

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

type DeployEntry = {
  startedAt: string;
  environment: string;
  result: string;
  commit: string;
  version: string | null;
};

export type DeployHistory = {
  deploys: DeployEntry[];
  skipped: number;
  // Deploys whose tag push failed, with the command that pushes the tag.
  pending?: (DeployEntry & { push: string })[];
};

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

type DeployCheck = DeployPlan['checks'][number];

function checkRow(check: DeployCheck, style: Style): string[] {
  const { name, error, note } = check;

  if (note) {
    return [style.pending('?'), `${name}: ${style.pending(note)}`];
  }

  return error ? [style.bad('✗'), style.bad(name)] : [style.good('✓'), name];
}

export function renderDeployPlan(plan: DeployPlan, style: Style): string[] {
  const { command, commit, version, environment, ref, environmentFiles } = plan;
  const none = style.dim('none');

  const rows = [
    [style.dim('commit'), commit ? `${commit.slice(0, 12)} (${version})` : style.bad('unresolved')],
    [style.dim('files'), names(environmentFiles, style)],
    [style.dim('variables'), names(plan.environmentVariables, style)],
    [style.dim('timeout'), plan.timeoutSeconds === null ? none : `${plan.timeoutSeconds}s`],
    [style.dim('tag'), planTag(plan)],
  ];

  return [
    `ace deploy ${style.bold(environment)} ${style.bold(ref)} would run: ${
      command ? style.action(command.map(shellQuote).join(' ')) : none
    }`,
    ...table(rows),
    `Checks, ${style.pending('as of the last fetch')} (a plan fetches nothing):`,
    ...table(plan.checks.map((check) => checkRow(check, style))),
    ...plan.changes.map((change) => `    ${style.dim(change)}`),
  ];
}

// What `ace plan ops` shows. The variables are names only: their values are never shown.
export function renderOpsPlan(plan: OpsPlan, style: Style): string[] {
  const { command, environment, task, summary, environmentFiles } = plan;
  const none = style.dim('none');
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
      [style.dim('files'), names(environmentFiles, style)],
      [style.dim('variables'), names(plan.environmentVariables, style)],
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

export function renderDeployHistory(history: DeployHistory, style: Style): string[] {
  const { deploys, skipped, pending } = history;
  const tags = skipped === 1 ? 'tag' : 'tags';

  return [
    ...(deploys.length ? deployRows(deploys, style) : ['No deploys on origin.']),
    ...(skipped
      ? [style.pending(`Skipped ${skipped} ${tags} under deploy/ Ace cannot read.`)]
      : []),
    ...renderPendingDeploys(pending ?? [], style),
  ];
}

type ScriptHelp = { script: string | null; text: string | null };

// What a header with no text says: which script has no help, and how to give it some.
function missingHelp(entry: ScriptHelp, view: View): string {
  const { script } = entry;
  const { data, style } = view;

  return style.dim(
    script === null
      ? `${data.task} has no help. Give it a summary: <one line> in ace.yaml.`
      : `${script} has no help. Start the comment block after the shebang with # ace: <one-line summary>.`,
  );
}

// One header prints as it is; two need to say whose each one is.
export function renderScriptHelp(view: View): string[] {
  const { data, style } = view;
  const entries = data.help as ScriptHelp[];
  const named = entries.length > 1;

  if (!entries.length) {
    return [`${data.environment} runs an argv command, so it has no script to read.`];
  }

  return entries.flatMap((entry, index) => [
    ...(index ? [''] : []),
    ...(named ? [style.dim(String(entry.script))] : []),
    entry.text ?? missingHelp(entry, view),
  ]);
}

type OpsEnvironment = {
  name: string;
  tasks: { name: string; readOnly: boolean; summary: string | null }[];
};

function opsTaskRows(declared: OpsEnvironment['tasks'], style: Style): string[] {
  if (!declared.length) {
    return [style.dim('  no ops tasks')];
  }

  return table(
    declared.map((task) => [
      style.action(task.name),
      style.dim(task.readOnly ? 'read-only' : ''),
      task.summary ?? '',
    ]),
  );
}

export function renderOpsList(view: View): string[] {
  const { data, style } = view;
  const { environments } = data as unknown as { environments: OpsEnvironment[] };

  if (!environments.length) {
    return ['No environments declared under deploy in ace.yaml.'];
  }

  return environments.flatMap(({ name, tasks }) => [
    style.bold(name),
    ...opsTaskRows(tasks, style),
  ]);
}
