import { join, relative, SEPARATOR } from '@std/path';
import { attempt, operation, type RejectionError, Rejection } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import {
  composeProjectName,
  composeNamePrefix,
  hasComposeNameShape,
} from '@/projects/compose-name.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { type HelpWarning, helpWarnings } from '@/deploys/lib/ops-checks.ts';
import type { Parallel } from '@/projects/schemas.ts';
import { listNamedWorkspaces, readWorkspaceMarker, workspacesRoot } from '@/projects/marker.ts';
import { createDerive } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import { createSelect } from '@/projects/operations/select.ts';

type DoctorInput = { directory: string };

const workingDirectoryLabel = 'com.docker.compose.project.working_dir';

type Project = NonNullable<DoctorOutput['project']>;

// `message` is the tool's own words, or the error when the tool could not be run at all.
type Tool = { available: boolean; version: string | null; message: string | RejectionError | null };

export type DoctorOutput = {
  // The exit code of the last Compose that refused to render a workspace's stack; absent when
  // none refused.
  composeExitCode?: number | null;
  tools: { docker: Tool; compose: Tool; git: Tool };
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
    // Volumes `docker compose down` left behind by stacks whose workspace is gone, found by the
    // Compose project name alone; `deleteDataCommand` deletes their data.
    leftoverVolumes: {
      composeProject: string;
      volumes: string[];
      deleteDataCommand: string;
      note: string;
    }[];
    invalidMarkers: { folder: string; error: RejectionError }[];
    // Why the named workspaces could not be listed; absent when they could. Orphans are not
    // looked for then: every workspace would look like one.
    workspacesRefusal?: RejectionError;
    // Scripts with no help, for a person to add it. They never fail the check.
    helpWarnings: HelpWarning[];
    // Tasks that run as shards, with their parallel block as the manifest resolves it.
    parallelTasks: { task: string; parallel: Parallel }[];
  };
};

const leftoverNote =
  "Volumes named like this project's workspaces, with no stack and no workspace folder. A project whose id starts with this one's can have volumes named the same way: check them before deleting. The command deletes their data.";

/**
 * Diagnostics.Doctor: reports and changes nothing: tool versions, then, inside a project, its
 * manifest, the isolation of each workspace, stacks that belong to no workspace and unusable
 * workspace markers. It raises no identifier: what it finds wrong is part of what it returns.
 *
 * @returns The tools and, inside a project, what was found about it.
 */
export function createDoctor({
  docker,
  inspection,
  compose,
  runner,
  signal,
  probe,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  compose: Compose;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  trace: Trace;
}) {
  const Select = createSelect({ trace });
  const Derive = createDerive({ inspection, probe, trace });

  return operation({
    name: 'Diagnostics.Doctor',
    trace,
    process,
  });

  async function process({ directory }: DoctorInput): Promise<DoctorOutput> {
    const tools = {
      docker: await tool(() => docker.command(['version', '--format', '{{.Server.Version}}'])),
      compose: await tool(() => docker.command(['compose', 'version', '--short'])),
      git: await tool(() =>
        runner.run({
          executable: 'git',
          argv: ['--version'],
          cwd: directory,
          env: {},
          stdin: 'closed',
          output: 'capture',
          timeoutMs: 10000,
          signal,
        }),
      ),
    };

    const selected = await refusalOr(() => Select.execute({ directory }));

    if (selected instanceof Rejection) {
      return { tools, project: unusableProject(selected.errors[0]) };
    }

    const { manifest, projectRoot } = selected;
    const listed = await refusalOr(() => listNamedWorkspaces({ manifest, projectRoot }));
    const named = listed instanceof Rejection ? [] : listed;
    const root = workspacesRoot(manifest, projectRoot);

    const folders = [
      { name: 'default', path: projectRoot },
      ...named.map((name) => ({ name, path: join(root, name) })),
    ];

    const workspaces: Project['workspaces'] = [];
    const refused: { composeExitCode?: number | null } = {};

    for (const { name, path } of folders) {
      const prepared = await refusalOr(async () =>
        compose.prepare({
          context: await Derive.execute({ directory: projectRoot, workspace: name }),
        }),
      );

      if (prepared instanceof Rejection && 'childExitCode' in prepared.fields) {
        refused.composeExitCode = prepared.fields.childExitCode as number | null;
      }

      workspaces.push({
        name,
        path,
        isolation: prepared instanceof Rejection ? prepared.errors : 'ok',
      });
    }

    // Folders that carry a marker no workspace can use: unreadable, or naming another workspace.
    const invalidMarkers: { folder: string; error: RejectionError }[] = [];

    try {
      const primaryRoot = await canonical(projectRoot);

      for await (const entry of listed instanceof Rejection ? [] : Deno.readDir(root)) {
        if (entry.isDirectory) {
          const folder = join(root, entry.name);
          const marker = await refusalOr(() => readWorkspaceMarker(folder));

          if (marker instanceof Rejection) {
            invalidMarkers.push({ folder, error: marker.errors[0] });
          } else if (
            marker &&
            (marker.workspace !== entry.name ||
              marker.project !== manifest.project.id ||
              (await canonical(marker.primaryRoot)) !== primaryRoot)
          ) {
            invalidMarkers.push({ folder, error: { id: 'workspace_marker_mismatch' } });
          }
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    // Stacks whose working directory is a workspace folder of this project that no longer exists or
    // no longer holds a valid marker. Compose records the directory on every container it starts.
    const orphans: Project['orphans'] = [];
    const valid = new Set(named);

    const containers = await attempt(null, () =>
      inspection.listByLabel('container', workingDirectoryLabel),
    );

    if (containers.success && !(listed instanceof Rejection)) {
      const counts = new Map<string, number>();

      for (const container of containers.data) {
        const labels = container.Config?.Labels ?? {};
        const ranFrom = labels[workingDirectoryLabel];
        const stack = labels['com.docker.compose.project'];

        if (ranFrom && stack && ranFrom !== root && contains(root, ranFrom)) {
          const [workspace] = relative(root, ranFrom).split(SEPARATOR);

          if (!valid.has(workspace)) {
            counts.set(stack, (counts.get(stack) ?? 0) + 1);
          }
        }
      }

      for (const [composeProject, count] of [...counts].sort()) {
        // `down` leaves a stack's volumes; they are listed by the same Compose project label.
        const owned = await attempt(null, () =>
          inspection.listByLabel('volume', `com.docker.compose.project=${composeProject}`),
        );

        const volumes = (owned.success ? owned.data : []).flatMap((volume) =>
          volume.Name ? [volume.Name] : [],
        );

        orphans.push({
          composeProject,
          containers: count,
          command: `docker compose --project-name ${composeProject} down --remove-orphans`,
          volumes,
          deleteDataCommand: volumes.length ? `docker volume rm ${volumes.join(' ')}` : null,
        });
      }
    }

    // Volumes whose Compose project looks like one of this project's workspaces but is neither a
    // workspace that exists nor a stack that still has containers (those are the orphans above, or
    // another project's).
    const existing = new Set<string>();

    for (const { name, path } of folders) {
      const stackName = await refusalOr(async () =>
        composeProjectName({
          project: manifest.project.id,
          workspace: name,
          folder: await canonical(path),
        }),
      );

      if (!(stackName instanceof Rejection)) {
        existing.add(stackName);
      }
    }

    const withContainers = new Set(
      (containers.success ? containers.data : []).flatMap((container) => {
        const stack = container.Config?.Labels?.['com.docker.compose.project'];

        return stack ? [stack] : [];
      }),
    );

    const leftovers = new Map<string, string[]>();

    const candidates = await attempt(null, () =>
      docker.command(['volume', 'ls', '--quiet', '--filter', 'label=com.docker.compose.project']),
    );

    const names =
      candidates.success && processSucceeded(candidates.data)
        ? candidates.data.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith(composeNamePrefix(manifest.project.id)))
        : [];

    for (const name of names) {
      const inspected = await attempt(null, () => docker.inspect('volume', name));

      const stack = inspected.success
        ? inspected.data?.Labels?.['com.docker.compose.project']
        : null;

      if (
        stack &&
        hasComposeNameShape(manifest.project.id, stack) &&
        !existing.has(stack) &&
        !withContainers.has(stack)
      ) {
        leftovers.set(stack, [...(leftovers.get(stack) ?? []), name]);
      }
    }

    const leftoverVolumes: Project['leftoverVolumes'] = [...leftovers]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([composeProject, volumes]) => ({
        composeProject,
        volumes: volumes.sort(),
        deleteDataCommand: `docker volume rm ${volumes.sort().join(' ')}`,
        note: leftoverNote,
      }));

    return {
      ...refused,
      tools,
      project: {
        id: manifest.project.id,
        manifest: { valid: true, error: null },
        workspaces,
        orphans,
        leftoverVolumes,
        invalidMarkers,
        ...(listed instanceof Rejection && { workspacesRefusal: listed.errors[0] }),
        helpWarnings: await helpWarnings(selected),
        parallelTasks: Object.entries(manifest.tasks).flatMap(([task, { parallel }]) =>
          parallel ? [{ task, parallel }] : [],
        ),
      },
    };
  }

  async function tool(run: () => ReturnType<Docker['command']>): Promise<Tool> {
    let outcome;

    try {
      outcome = await run();
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      return { available: false, version: null, message: error.errors[0] };
    }

    return processSucceeded(outcome)
      ? { available: true, version: outcome.stdout.trim(), message: null }
      : { available: false, version: null, message: outcome.stderr.trim() };
  }
}

// Outside a project only the tools are checked; a project that cannot be read says why.
function unusableProject(error: RejectionError): DoctorOutput['project'] {
  if (error.id === 'project_required') {
    return null;
  }

  return {
    id: null,
    manifest: { valid: false, error },
    workspaces: [],
    orphans: [],
    leftoverVolumes: [],
    invalidMarkers: [],
    helpWarnings: [],
    parallelTasks: [],
  };
}

// What `run` gives, or the refusal it raised: doctor reports a refusal, it does not stop at one.
async function refusalOr<T>(run: () => Promise<T>): Promise<T | Rejection> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return error;
  }
}
