import { join } from '@std/path';
import { attempt, operation, type RejectionError, Rejection } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/compose-name.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { type HelpWarning, helpWarnings } from '@/deploys/lib/ops-checks.ts';
import type { Parallel } from '@/projects/schemas.ts';
import { listNamedWorkspaces, readWorkspaceMarker, workspacesRoot } from '@/projects/marker.ts';
import { Derive } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import { Select } from '@/projects/operations/select.ts';
import { measuredUnused, stackOwner } from '@/workspaces/stack-owner.ts';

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
    // volumes and networks (all Docker records), `suggested` that it is 30 days or more ago, and
    // `command` then removes them; Ace cannot tell they are unused or that they are this
    // checkout's.
    ownerUnknown: {
      composeProject: string;
      volumes: string[];
      networks: string[];
      measured: string | null;
      suggested: boolean;
      command: string | null;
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
  now,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  compose: Compose;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  // The clock, for how long ago an unowned stack's objects were made.
  now: () => Date;
  trace: Trace;
}) {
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
          context: await Derive.execute({
            inspection,
            probe,
            directory: projectRoot,
            workspace: name,
          }),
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

    const directories = new Map<string, string[]>();

    for (const container of containers.success ? containers.data : []) {
      const labels = container.Config?.Labels ?? {};
      const stack = labels['com.docker.compose.project'];
      const ranFrom = labels[workingDirectoryLabel];

      if (stack) {
        directories.set(stack, [...(directories.get(stack) ?? []), ...(ranFrom ? [ranFrom] : [])]);
      }
    }

    const ownerOf = (stack: string) =>
      stackOwner({
        project: manifest.project.id,
        stack,
        workingDirectories: directories.get(stack) ?? [],
        workspacesRoot: root,
        validWorkspaces: valid,
      });

    if (containers.success && !(listed instanceof Rejection)) {
      for (const [composeProject, ranFrom] of [...directories].sort()) {
        if (ownerOf(composeProject) === 'leftover') {
          // `down` leaves a stack's volumes; they are listed by the same Compose project label.
          const owned = await attempt(null, () =>
            inspection.listByLabel('volume', `com.docker.compose.project=${composeProject}`),
          );

          const volumes = (owned.success ? owned.data : []).flatMap((volume) =>
            volume.Name ? [volume.Name] : [],
          );

          orphans.push({
            composeProject,
            containers: ranFrom.length,
            command: `docker compose --project-name ${composeProject} down --remove-orphans`,
            volumes,
            deleteDataCommand: volumes.length ? `docker volume rm ${volumes.join(' ')}` : null,
          });
        }
      }
    }

    // Stacks of this project's name shape with no container and not a workspace of this checkout:
    // nothing on their volumes and networks says whose they are.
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

    const objects = new Map<string, { volumes: Inspection[]; networks: Inspection[] }>();

    for (const kind of ['volume', 'network'] as const) {
      const listedObjects = await attempt(null, () =>
        inspection.listByLabel(kind, 'com.docker.compose.project'),
      );

      for (const object of listedObjects.success ? listedObjects.data : []) {
        const stack = object.Labels?.['com.docker.compose.project'];

        if (
          stack &&
          !existing.has(stack) &&
          directories.get(stack) === undefined &&
          ownerOf(stack) === 'unknown'
        ) {
          const held = objects.get(stack) ?? { volumes: [], networks: [] };

          held[kind === 'volume' ? 'volumes' : 'networks'].push(object);
          objects.set(stack, held);
        }
      }
    }

    const ownerUnknown: Project['ownerUnknown'] = [...objects]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([composeProject, { volumes, networks }]) => {
        const volumeNames = volumes.flatMap(({ Name }) => (Name ? [Name] : [])).sort();
        const networkNames = networks.flatMap(({ Name }) => (Name ? [Name] : [])).sort();

        const { date, suggested } = measuredUnused({
          created: [...volumes.map((v) => v.CreatedAt), ...networks.map((n) => n.Created)],
          now: now(),
        });

        const removals = [
          ...(networkNames.length ? [`docker network rm ${networkNames.join(' ')}`] : []),
          ...(volumeNames.length ? [`docker volume rm ${volumeNames.join(' ')}`] : []),
        ];

        return {
          composeProject,
          volumes: volumeNames,
          networks: networkNames,
          measured: date,
          suggested,
          command: suggested ? removals.join(' && ') : null,
        };
      });

    return {
      ...refused,
      tools,
      project: {
        id: manifest.project.id,
        manifest: { valid: true, error: null },
        workspaces,
        orphans,
        leftoverVolumes: [],
        ownerUnknown,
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
    ownerUnknown: [],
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
