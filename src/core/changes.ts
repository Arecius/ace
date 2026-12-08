// What Ace changed beyond what a command names, so that nothing is changed without saying so. Each
// kind is one list of the envelope's `report`, which a program reads even with `--quiet`, and each
// change is an event too. A person reads it as a notice.
import type { Notice } from '@/core/notice.ts';
import { currentTrace } from '@/core/trace.ts';

export type Changes = {
  // Services of another workspace stopped so that its volume is copied.
  sourceStops: { workspace: string; volume: string; services: string[]; startedAgain: boolean };
  // The shared proxy: `workspace` is the one the command works on, `network` only when it joined or
  // left one.
  proxyChanges: {
    action: 'started' | 'replaced' | 'reloaded' | 'removed' | 'connected' | 'disconnected';
    network: string | null;
    workspace: string | null;
  };
  // A step on the shared proxy that failed while the command went on: the identifier of the
  // failure and what Docker said.
  proxyFailures: { error: string; stderr: string; workspace: string | null };
  // A share tunnel a `stop`, `down` or `workspace remove` removed.
  sharesRemoved: { endpoint: string; service: string; provider: string };
  // A share tunnel a `stop` or `down` could not remove; `endpoint` and `provider` are null when
  // the shares could not even be listed.
  shareFailures: { endpoint: string | null; provider: string | null; stderr: string };
  // A deploy's tag kept in the checkout only.
  localTags: { tag: string; commit: string };
  // A deploy's tag sent to origin; `pushed` stays false when it could not be.
  tagPushes: { tag: string; commit: string; pushed: boolean };
  // A branch a new worktree checked out in the project's repository.
  branchesCheckedOut: { branch: string; folder: string };
  // The worktree another project of the repository made, which a new workspace of this one took;
  // on no branch, `branch` is null and `commit` is the commit it is on.
  worktreeShared:
    | { folder: string; branch: string }
    | { folder: string; branch: null; commit: string | null };
  // A worktree whose folder was deleted, which Git forgot while a workspace was made.
  worktreesForgotten: { folder: string };
  // A worktree `workspace remove` left, as other projects of the repository still use it, or Ace
  // could not tell; `usedBy` holds their paths below the top of the repository.
  worktreeKept: { folder: string; usedBy: string[] };
  // A link a move of the project broke.
  linksRepaired: { path: string };
  // A file a workspace that was there lacked and was given again.
  workspaceFiles: { workspace: string; path: string };
  snapshotsCreated: { workspace: string; volume: string; snapshot: string };
  snapshotsDeleted: { snapshot: string; stack: string };
  // The machine's BuildKit cache.
  buildCachePrunes: { unusedForHours: number; finished: boolean };
  buildImagesRemoved: { count: number; unusedForHours: number };
};

// Adds a change to its list in the report and logs it. Gives the entry, for `updateChange`.
export function recordChange<K extends keyof Changes>(kind: K, change: Changes[K]): Changes[K] {
  const { report } = currentTrace();

  report[kind] = [...((report[kind] as Changes[K][] | undefined) ?? []), change];
  log('change', { kind, ...change });

  return change;
}

// What became of a change already recorded, such as services started again.
export function updateChange<K extends keyof Changes>(
  kind: K,
  change: Changes[K],
  became: Partial<Changes[K]>,
): void {
  // The report holds this very object.
  Object.assign(change, became);
  log('change', { kind, ...change });
}

// A notice from where no sink was handed in, said by the command line whatever called.
export function announce(notice: Notice): void {
  log('notice', notice);
}

function log(event: 'change' | 'notice', context: Record<string, unknown>): void {
  const trace = currentTrace();

  trace.emit({
    timestamp: new Date().toISOString(),
    level: 'info',
    event,
    invocationId: trace.invocationId,
    correlationId: trace.invocationId,
    transactionId: null,
    operation: 'Ace',
    projectId: trace.projectId,
    workspaceId: trace.workspaceId,
    context,
  });
}
