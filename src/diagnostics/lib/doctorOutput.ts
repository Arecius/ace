import type { UnknownSnapshot } from '@/volumes/operations/release.ts';
import type { RejectionError } from '@/core/operation.ts';
import type { HelpWarning } from '@/deploys/lib/opsChecks.ts';
import type { Parallel } from '@/projects/schemas.ts';

// `message` is the tool's own words, or the error when the tool could not be run at all.
type Tool = { available: boolean; version: string | null; message: string | RejectionError | null };

// What is wrong with the installed Git, and what is refused because of it.
export type GitFinding =
  | { id: 'git_too_old'; installed: string; minimum: string; unavailable: string[] }
  | { id: 'git_version_unreadable'; minimum: string };

export type DoctorOutput = {
  // The exit code of the last Compose that refused to render a workspace's stack; absent when
  // none refused.
  composeExitCode?: number | null;
  tools: { docker: Tool; compose: Tool; git: Tool & { finding?: GitFinding } };
  // `null` outside a project: only the tools are checked there.
  project: null | {
    id: string | null;
    manifest: { valid: boolean; error: RejectionError | null };
    workspaces: { name: string; path: string; isolation: 'ok' | RejectionError[] }[];
    // `command` removes the containers and network; `deleteDataCommand` removes the volumes.
    orphans: {
      composeProject: string;
      containers: number;
      command: string;
      volumes: string[];
      deleteDataCommand: string | null;
    }[];
    // Always empty: a stack with no container has an unknown owner and is in `ownerUnknown`. Kept
    // so a script reading the key still finds it.
    leftoverVolumes: {
      composeProject: string;
      volumes: string[];
      deleteDataCommand: string;
      note: string;
    }[];
    // Stacks of this project's name shape with no container and not a workspace of this checkout:
    // nothing on them says whose they are. `measured` is the newest creation time among their
    // volumes and networks (a Docker record); Ace cannot tell they are unused or that they are
    // this checkout's. `ace workspace prune` lists them and removes them on a yes.
    ownerUnknown: {
      composeProject: string;
      volumes: string[];
      networks: string[];
      measured: string | null;
    }[];
    invalidMarkers: { folder: string; error: RejectionError }[];
    // Unused seed snapshots made at a folder where no checkout of the project is now; absent when none.
    unknownSnapshots?: UnknownSnapshot[];
    // Present when the workspaces folder also holds the workspaces of other checkouts of the
    // project. `suggested` is a value of `git config ace.workspacesRoot` for one of its own.
    sharedWorkspaces?: { folder: string; checkouts: string[]; suggested: string };
    // Folder workspaces left in the folder a project below the top of its repository used before it
    // had worktrees; absent when none.
    oldWorkspaces?: { id: 'workspaces_old_folder'; folder: string; workspaces: string[] };
    // Why the named workspaces could not be listed; absent when they could. Orphans are not
    // looked for then: every workspace would look like one.
    workspacesRefusal?: RejectionError;
    // Scripts with no help, for a person to add it. They never fail the check.
    helpWarnings: HelpWarning[];
    // Tasks that run as shards, with their parallel block as the manifest resolves it.
    parallelTasks: { task: string; parallel: Parallel }[];
  };
};
