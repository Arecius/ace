import { join } from '@std/path';
import { operation, type RejectionError, Rejection } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/composeName.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { helpWarnings } from '@/deploys/lib/opsChecks.ts';
import { listNamedWorkspaces, readWorkspaceMarker, workspacesRoot } from '@/projects/marker.ts';
import { Derive } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { Select } from '@/projects/operations/select.ts';
import { unusableProject } from '@/diagnostics/lib/unusableProject.ts';
import { collectUnknown, workingDirectories, unknownStacks } from '@/diagnostics/lib/stacks.ts';
import { stackOwner } from '@/workspaces/stackOwner.ts';

import type { DoctorOutput } from '@/diagnostics/lib/doctorOutput.ts';

export type DoctorInput = {
  docker: Docker;
  inspection: DockerInspection;
  compose: Compose;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  directory: string;
};

const workingDirectoryLabel = 'com.docker.compose.project.working_dir';

type Project = NonNullable<DoctorOutput['project']>;

export type { DoctorOutput } from '@/diagnostics/lib/doctorOutput.ts';

/**
 * Diagnostics.Doctor: reports and changes nothing: tool versions, then, inside a project, its
 * manifest, the isolation of each workspace, stacks that belong to no workspace and unusable
 * workspace markers. It raises no identifier: what it finds wrong is part of what it returns.
 *
 * @returns The tools and, inside a project, what was found about it.
 */
export const Doctor = operation({
  name: 'Diagnostics.Doctor',
  process,
});

async function process({
  docker,
  inspection,
  compose,
  runner,
  signal,
  probe,
  directory,
}: DoctorInput): Promise<DoctorOutput> {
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

  const containers = await refusalOr(() =>
    inspection.listByLabel('container', workingDirectoryLabel),
  );

  const directories = workingDirectories(containers instanceof Rejection ? [] : containers);

  const ownerOf = (stack: string) =>
    stackOwner({
      project: manifest.project.id,
      stack,
      workingDirectories: directories.get(stack) ?? [],
      workspacesRoot: root,
      validWorkspaces: valid,
    });

  if (!(containers instanceof Rejection) && !(listed instanceof Rejection)) {
    for (const [composeProject, ranFrom] of [...directories].sort()) {
      if (ownerOf(composeProject) === 'leftover') {
        // `down` leaves a stack's volumes; they are listed by the same Compose project label.
        const owned = await refusalOr(() =>
          inspection.listByLabel('volume', `com.docker.compose.project=${composeProject}`),
        );

        const volumes = (owned instanceof Rejection ? [] : owned).flatMap((volume) =>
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

  let objects = new Map<string, { volumes: Inspection[]; networks: Inspection[] }>();

  for (const kind of ['volume', 'network'] as const) {
    const listedObjects = await refusalOr(() =>
      inspection.listByLabel(kind, 'com.docker.compose.project'),
    );

    objects = collectUnknown(
      objects,
      listedObjects instanceof Rejection ? [] : listedObjects,
      kind,
      existing,
      directories,
      ownerOf,
    );
  }

  const ownerUnknown = unknownStacks(objects);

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

async function tool(
  run: () => ReturnType<Docker['command']>,
): Promise<DoctorOutput['tools']['docker']> {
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
