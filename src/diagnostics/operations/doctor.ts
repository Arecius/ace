import { join, relative, SEPARATOR } from '@std/path';
import { attempt, succeed } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import {
  composeProjectName,
  composeNamePrefix,
  hasComposeNameShape,
} from '@/projects/compose-name.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { type HelpWarning, helpWarnings } from '@/deploys/lib/ops-checks.ts';
import type { Parallel } from '@/projects/schemas.ts';
import { listNamedWorkspaces, readWorkspaceMarker, workspacesRoot } from '@/projects/marker.ts';
import { createDerive } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import { createSelect } from '@/projects/operations/select.ts';

type DoctorInput = { directory: string };

const workingDirectoryLabel = 'com.docker.compose.project.working_dir';

type Tool = { available: boolean; version: string | null; message: string | null };

export type DoctorOutput = {
  tools: { docker: Tool; compose: Tool; git: Tool };
  // `null` outside a project: only the tools are checked there.
  project: null | {
    id: string | null;
    manifest: { valid: boolean; error: string | null };
    workspaces: { name: string; path: string; isolation: 'ok' | string[] }[];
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
    invalidMarkers: { folder: string; error: string }[];
    // Scripts with no help, for a person to add it. They never fail the check.
    helpWarnings: HelpWarning[];
    // Tasks that run as shards, with their parallel block as the manifest resolves it.
    parallelTasks: { task: string; parallel: Parallel }[];
  };
};

const leftoverNote =
  "Volumes named like this project's workspaces, with no stack and no workspace folder. A project whose id starts with this one's can have volumes named the same way: check them before deleting. The command deletes their data.";

// Reports and changes nothing: tool versions, then, inside a project, its manifest, the
// isolation of each workspace, stacks that belong to no workspace and unusable workspace markers.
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

  async function tool(run: () => ReturnType<Docker['command']>): Promise<Tool> {
    const result = await run();

    if (!result.success) {
      return { available: false, version: null, message: result.errors[0] };
    }

    return processSucceeded(result.data)
      ? { available: true, version: result.data.stdout.trim(), message: null }
      : { available: false, version: null, message: result.data.stderr.trim() };
  }

  return operation<DoctorInput, DoctorOutput>('Diagnostics.Doctor', trace, async (input) => {
    const tools = {
      docker: await tool(() => docker.command(['version', '--format', '{{.Server.Version}}'])),
      compose: await tool(() => docker.command(['compose', 'version', '--short'])),
      git: await tool(() =>
        runner.run({
          executable: 'git',
          argv: ['--version'],
          cwd: input.directory,
          env: {},
          stdin: 'closed',
          output: 'capture',
          timeoutMs: 10000,
          signal,
        }),
      ),
    };

    const selected = await attempt(trace, () => Select.execute({ directory: input.directory }));

    if (!selected.success && selected.errors[0] === 'project_required') {
      return succeed({ tools, project: null });
    }

    if (!selected.success) {
      return succeed({
        tools,
        project: {
          id: null,
          manifest: { valid: false, error: selected.errors[0] },
          workspaces: [],
          orphans: [],
          leftoverVolumes: [],
          invalidMarkers: [],
          helpWarnings: [],
          parallelTasks: [],
        },
      });
    }

    const { manifest, projectRoot } = selected.data;
    const named = await attempt(trace, () => listNamedWorkspaces({ manifest, projectRoot }));
    const root = workspacesRoot(manifest, projectRoot);

    const folders = [
      { name: 'default', path: projectRoot },
      ...(named.success ? named.data : []).map((name) => ({ name, path: join(root, name) })),
    ];

    const workspaces: NonNullable<DoctorOutput['project']>['workspaces'] = [];

    for (const { name, path } of folders) {
      const derived = await attempt(trace, () =>
        Derive.execute({ directory: projectRoot, workspace: name }),
      );

      let isolation: 'ok' | string[] = 'ok';

      if (derived.success) {
        const prepared = await attempt(trace, () => compose.prepare({ context: derived.data }));

        if (!prepared.success) {
          isolation = prepared.errors;
        }
      } else {
        isolation = derived.errors;
      }

      workspaces.push({ name, path, isolation });
    }

    // Folders that carry a marker no workspace can use: unreadable, or naming another workspace.
    const invalidMarkers: { folder: string; error: string }[] = [];

    try {
      const primaryRoot = await canonical(projectRoot);

      for await (const entry of Deno.readDir(root)) {
        if (entry.isDirectory) {
          const folder = join(root, entry.name);
          const marker = await attempt(trace, () => readWorkspaceMarker(folder));

          if (!marker.success) {
            invalidMarkers.push({ folder, error: marker.errors[0] });
          } else if (
            marker.data &&
            (marker.data.workspace !== entry.name ||
              marker.data.project !== manifest.project.id ||
              (await canonical(marker.data.primaryRoot)) !== primaryRoot)
          ) {
            invalidMarkers.push({ folder, error: 'workspace_marker_mismatch' });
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
    const orphans: NonNullable<DoctorOutput['project']>['orphans'] = [];
    const valid = new Set(named.success ? named.data : []);
    const containers = await inspection.listByLabel('container', workingDirectoryLabel);

    if (containers.success) {
      const counts = new Map<string, number>();

      for (const container of containers.data) {
        const labels = container.Config?.Labels ?? {};
        const directory = labels[workingDirectoryLabel];
        const stack = labels['com.docker.compose.project'];

        if (directory && stack && directory !== root && contains(root, directory)) {
          const [workspace] = relative(root, directory).split(SEPARATOR);

          if (!valid.has(workspace)) {
            counts.set(stack, (counts.get(stack) ?? 0) + 1);
          }
        }
      }

      for (const [composeProject, count] of [...counts].sort()) {
        // `down` leaves a stack's volumes; they are listed by the same Compose project label.
        const owned = await inspection.listByLabel(
          'volume',
          `com.docker.compose.project=${composeProject}`,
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
      const stackName = await attempt(trace, async () =>
        composeProjectName({
          project: manifest.project.id,
          workspace: name,
          folder: await canonical(path),
        }),
      );

      if (stackName.success) {
        existing.add(stackName.data);
      }
    }

    const withContainers = new Set(
      (containers.success ? containers.data : []).flatMap((container) => {
        const stack = container.Config?.Labels?.['com.docker.compose.project'];

        return stack ? [stack] : [];
      }),
    );

    const leftovers = new Map<string, string[]>();

    const candidates = await docker.command([
      'volume',
      'ls',
      '--quiet',
      '--filter',
      'label=com.docker.compose.project',
    ]);

    const names =
      candidates.success && processSucceeded(candidates.data)
        ? candidates.data.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith(composeNamePrefix(manifest.project.id)))
        : [];

    for (const name of names) {
      const inspected = await docker.inspect('volume', name);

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

    const leftoverVolumes: NonNullable<DoctorOutput['project']>['leftoverVolumes'] = [...leftovers]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([composeProject, volumes]) => ({
        composeProject,
        volumes: volumes.sort(),
        deleteDataCommand: `docker volume rm ${volumes.sort().join(' ')}`,
        note: leftoverNote,
      }));

    return succeed({
      tools,
      project: {
        id: manifest.project.id,
        manifest: { valid: true, error: null },
        workspaces,
        orphans,
        leftoverVolumes,
        invalidMarkers,
        helpWarnings: await helpWarnings(selected.data),
        parallelTasks: Object.entries(manifest.tasks).flatMap(([task, { parallel }]) =>
          parallel ? [{ task, parallel }] : [],
        ),
      },
    });
  });
}
