import type { Envelope } from '@/cli/output.ts';
import { plainStyle, type Style } from '@/cli/style.ts';
import type { ShardRun } from '@/tasks/shards.ts';
import {
  type DeployHistory,
  type DeployPlan,
  type OpsPlan,
  renderDeployHistory,
  renderDeployPlan,
  renderOpsList,
  renderOpsPlan,
  renderScriptHelp,
} from '@/cli/human/deploys.ts';
import { type Data, type View } from '@/cli/human/shared.ts';
import {
  renderProxyDown,
  renderProxyStatus,
  renderProxySync,
  renderProxyTrust,
} from '@/cli/human/proxy.ts';
import { renderDebuggers, renderDetached } from '@/cli/human/debug.ts';
import { renderInit, renderPlanInit } from '@/cli/human/init.ts';
import { renderShareStart, renderShareStop } from '@/cli/human/share.ts';
import {
  renderDown,
  renderLogsNotice,
  renderOpened,
  renderPlanUp,
  renderRestarted,
  renderStatus,
  renderStopped,
  renderUp,
} from '@/cli/human/stacks.ts';
import { renderPlanTask, renderShardRun, renderSlots, renderTaskList } from '@/cli/human/tasks.ts';
import { renderDoctor, renderSkill } from '@/cli/human/tools.ts';
import { renderImagesPruned, renderVolumesImported } from '@/cli/human/volumes.ts';
import {
  renderCreated,
  renderPruned,
  renderRemoved,
  renderWorkspaces,
} from '@/cli/human/workspaces.ts';

export type { DeployPlan, OpsPlan };

export { renderDeployHistory, renderDeployPlan, renderOpsPlan, renderShardRun };

export { renderPendingDeploys } from '@/cli/human/deploys.ts';

// What a person reads when they run a command without --json: a few plain lines per command.
// The envelope stays the contract for scripts and agents (`--json`); this view drops ids and
// fields that only matter to a program.

function renderNothing(): string[] {
  return [];
}

// A task that ran once prints nothing more than its own output; shards end with a summary.
function renderTaskRun(view: View): string[] {
  const { data, style } = view;

  return data.shards ? renderShardRun(data.shards as ShardRun, style) : [];
}

function renderDeployPlanView(view: View): string[] {
  return renderDeployPlan(view.data as unknown as DeployPlan, view.style);
}

// A status script runs after the history, which is printed first for that reason.
function renderDeployList(view: View): string[] {
  const { data, style } = view;

  return data.status ? [] : renderDeployHistory(data as unknown as DeployHistory, style);
}

function renderOpsPlanView(view: View): string[] {
  return renderOpsPlan(view.data as unknown as OpsPlan, view.style);
}

// Commands whose own output is the result (task, exec, logs, a foreground start) print nothing
// more on success, so their output can be piped as is.
const views: Record<string, (view: View) => string[]> = {
  'Workspaces.Up': renderUp,
  'Stacks.Status': renderStatus,
  'Stacks.Plan': renderPlanUp,
  'Stacks.Restart': renderRestarted,
  'Stacks.Stop': renderStopped,
  'Stacks.Down': renderDown,
  'Stacks.Open': renderOpened,
  'Stacks.Logs': renderLogsNotice,
  'Stacks.Start': renderNothing,
  'Tasks.Run': renderTaskRun,
  'Tasks.Exec': renderNothing,
  'Tasks.List': renderTaskList,
  'Tasks.Plan': renderPlanTask,
  'Deploys.Run': renderNothing,
  'Deploys.Plan': renderDeployPlanView,
  'Deploys.List': renderDeployList,
  'Deploys.Help': renderScriptHelp,
  'Ops.List': renderOpsList,
  'Ops.Plan': renderOpsPlanView,
  'Ops.Run': renderNothing,
  'Stacks.Compose': renderNothing,
  'Ops.Help': renderScriptHelp,
  'Workspaces.List': renderWorkspaces,
  'Workspaces.Create': renderCreated,
  'Workspaces.Remove': renderRemoved,
  'Workspaces.Prune': renderPruned,
  'Diagnostics.Doctor': renderDoctor,
  'Skills.Install': renderSkill,
  'Slots.List': renderSlots,
  'Stacks.PruneImages': renderImagesPruned,
  'Volumes.Import': renderVolumesImported,
  'Proxy.Status': renderProxyStatus,
  'Proxy.Sync': renderProxySync,
  'Proxy.Down': renderProxyDown,
  'Proxy.Trust': renderProxyTrust,
  'Share.Start': renderShareStart,
  'Share.Stop': renderShareStop,
  'Debug.Fetch': renderDebuggers,
  'Debug.Attach': renderDetached,
  'Projects.Init': renderInit,
  'Projects.Init.Plan': renderPlanInit,
};

// A list as lines: each item behind a dash, its own fields indented under it.
function plainList(items: unknown[], style: Style, indent: string): string[] {
  return items.flatMap((item) =>
    item !== null && typeof item === 'object'
      ? plain(item, style, `${indent}  `).map((line, index) =>
          index === 0 ? `${indent}- ${line.trimStart()}` : line,
        )
      : [`${indent}- ${item}`],
  );
}

// An object as lines: `key: value`, with a nested value indented under its key.
function plainObject(value: object, style: Style, indent: string): string[] {
  return Object.entries(value).flatMap(([key, item]) =>
    item !== null && typeof item === 'object'
      ? [`${indent}${style.dim(`${key}:`)}`, ...plain(item, style, `${indent}  `)]
      : [`${indent}${style.dim(`${key}:`)} ${item}`],
  );
}

// Fallback for a result without its own view: indented `key: value` lines.
function plain(value: unknown, style: Style, indent = ''): string[] {
  if (Array.isArray(value)) {
    return plainList(value, style, indent);
  }

  if (value !== null && typeof value === 'object') {
    return plainObject(value, style, indent);
  }

  return [`${indent}${value}`];
}

export function renderHuman(envelope: Envelope, style: Style = plainStyle): string {
  if (!envelope.result.success) {
    return '';
  }

  const data = envelope.result.data as Data;
  const render = views[envelope.operation];
  const lines = render ? render({ style, envelope, data }) : plain(data, style);

  return lines.length ? `${lines.join('\n')}\n` : '';
}
