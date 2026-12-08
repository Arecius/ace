import type { RejectionError } from '@/core/operation.ts';
import type { Parallel } from '@/projects/schemas.ts';
import type { Envelope } from '@/cli/output.ts';
import { type Style, visibleLength } from '@/cli/style.ts';
import type { WorkspaceStart } from '@/workspaces/operations/ensure.ts';

export type Data = Record<string, unknown>;

export type Service = { service: string; state: string; exitCode?: number | null };

// What every view of a result reads: how things are painted, the whole envelope and the data of its
// result.
export type View = { style: Style; envelope: Envelope; data: Data };

// An error as a person reads it in a line of a report: its identifier, then what it is about.
// Free text is said as it is.
export function errorText(error: string | RejectionError | null): string {
  if (error === null || typeof error === 'string') {
    return error ?? '';
  }

  const { id, ...parameters } = error;

  return [id, ...Object.values(parameters)].join(':');
}

function columnWidth(rows: string[][], column: number): number {
  return Math.max(...rows.map((row) => visibleLength(row[column])));
}

function padCell(cell: string, width: number): string {
  return cell + ' '.repeat(width - visibleLength(cell));
}

// Columns padded to the widest cell as the terminal shows it; each row starts with two spaces.
export function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, column) => columnWidth(rows, column));

  return rows.map((row) =>
    `  ${row.map((cell, column) => padCell(cell, widths![column])).join('  ')}`.trimEnd(),
  );
}

export function list(items: string[]): string {
  return items.length ? items.join(', ') : 'none';
}

// The items on one line, or a dim `none`.
export function names(items: string[], style: Style): string {
  return items.length ? items.join(', ') : style.dim('none');
}

// The project and workspace the command ran in.
export function title(view: View): string {
  const { envelope, style } = view;

  return style.bold([envelope.projectId, envelope.workspace].filter(Boolean).join(' · '));
}

// A parallel block in one line: `shards auto (max 6), 0.5 cpus and 1g memory each, setup test:db`.
export function describeParallel(parallel: Parallel): string {
  const { shards, max, cpus, memory, shardSetup, shardTeardown } = parallel;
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

const stateLabels: Record<string, string> = {
  absent: 'not created',
  unverified: 'running (no health check)',
};

// Up and well: green. On its way or unknown: yellow. Failed: red. Not there or stopped cleanly:
// dim.
export function paintState(
  state: string,
  exitCode: number | null | undefined,
  style: Style,
): string {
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

// A row per service with its state painted.
export function services(entries: Service[], style: Style): string[] {
  if (!entries.length) {
    return [];
  }

  return table(
    entries.map(({ service, state, exitCode }) => [service, paintState(state, exitCode, style)]),
  );
}

// `Created workspace fix`, with where a new worktree of the project's own checkout starts.
export function createdWorkspace(name: string, data: Data, style: Style): string {
  const created = `Created workspace ${style.bold(name)}`;
  const { branch, startCommit, startedFrom } = data as Partial<WorkspaceStart>;

  if (!branch || !startCommit || !startedFrom) {
    return created;
  }

  const where = {
    checkout: 'the commit this checkout is on',
    branch: `branch ${branch} here`,
    origin_branch: `branch origin/${branch}`,
  }[startedFrom];

  return `${created} on branch ${style.bold(branch)}, from ${startCommit.slice(0, 12)} (${where})`;
}
