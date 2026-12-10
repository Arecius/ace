import { Prepare } from '@/stacks/operations/prepare.ts';
import { basename } from '@std/path';
import { operation, Rejection } from '@/core/operation.ts';
import { gitTooOld, minimumGitVersion, parseGitVersion } from '@/core/gitVersion.ts';
import type { Compose, Docker, DockerInspection } from '@/docker/docker.ts';
import { FetchComposeVersion } from '@/docker/operations/fetchComposeVersion.ts';
import { FetchVersion } from '@/docker/operations/fetchVersion.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import {
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process/request.ts';
import { ListHelpWarnings } from '@/deploys/operations/listHelpWarnings.ts';
import { ListHeldFolders } from '@/workspaces/operations/listHeldFolders.ts';
import { ListNamed } from '@/workspaces/operations/listNamed.ts';
import { FetchRoot } from '@/workspaces/operations/fetchRoot.ts';
import { FetchFolder } from '@/workspaces/operations/fetchFolder.ts';
import { FetchCheckout } from '@/workspaces/operations/fetchCheckout.ts';
import { ListOtherCheckouts } from '@/workspaces/operations/listOtherCheckouts.ts';
import { FetchSuggestedRoot } from '@/workspaces/operations/fetchSuggestedRoot.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { Derive } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { FetchSnapshotOwners } from '@/workspaces/operations/fetchSnapshotOwners.ts';
import { ListUnusedSnapshots } from '@/volumes/operations/listUnusedSnapshots.ts';
import { unusableProject } from '@/diagnostics/lib/unusableProject.ts';
import { refusalOr } from '@/diagnostics/lib/refusalOr.ts';
import { type Folder, type Owners, workingDirectories } from '@/diagnostics/lib/stacks.ts';
import { invalidMarkersIn } from '@/diagnostics/queries/invalidMarkers.ts';
import { leftoverStacks } from '@/diagnostics/queries/leftoverStacks.ts';
import { oldFolderWorkspaces } from '@/diagnostics/queries/oldFolderWorkspaces.ts';
import { unownedStacks } from '@/diagnostics/queries/unownedStacks.ts';

import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';

export type DoctorInput = {
  docker: Docker;
  inspection: DockerInspection;
  compose: Compose;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  directory: string;
};

export type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';

type Project = NonNullable<DoctorOutput['project']>;

const workingDirectoryLabel = 'com.docker.compose.project.working_dir';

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

async function process(input: DoctorInput): Promise<DoctorOutput> {
  const { inspection, directory } = input;
  const tools = await checkTools(input);
  const selected = await refusalOr(Select.execute({ directory }));

  if (selected instanceof Rejection) {
    return { tools, project: unusableProject(selected.errors[0]) };
  }

  const { manifest, projectRoot } = selected;
  const listed = await refusalOr(ListNamed.execute({ manifest, projectRoot }));
  const named = listed instanceof Rejection ? [] : listed;
  const root = await FetchRoot.execute({ manifest, projectRoot });
  const others = await ListOtherCheckouts.execute({ manifest, projectRoot });
  const { projectPath } = await FetchCheckout.execute({ manifest, projectRoot });

  const folderOf = async (name: string) => ({
    name,
    path: await FetchFolder.execute({ root, name, projectPath }),
  });

  const folders = [
    { name: 'default', path: projectRoot },
    ...(await Promise.all(named.map(folderOf))),
  ];

  const { workspaces, refused } = await isolationOfEach(input, projectRoot, folders);
  const markers = { project: manifest.project.id, projectRoot, root, workspaces: named };

  // Another checkout's workspaces are not this one's to report on.
  const invalidMarkers = (await invalidMarkersIn(markers, listed instanceof Rejection)).filter(
    ({ folder }) => !others.workspaces.has(basename(folder)),
  );

  // Stacks whose working directory is a folder under the workspaces root that holds no workspace
  // any more. Compose records the directory on every container it starts.
  const containers = await refusalOr(
    ListContainersByLabel.execute({ inspection, label: workingDirectoryLabel }),
  );

  const held = await refusalOr(ListHeldFolders.execute({ manifest, projectRoot }));

  const owners: Owners = {
    project: manifest.project.id,
    directories: workingDirectories(containers instanceof Rejection ? [] : containers),
    workspacesRoot: root,
    heldFolders: new Set(held instanceof Rejection ? [] : held),
    others,
  };

  const orphans =
    containers instanceof Rejection || held instanceof Rejection
      ? []
      : await leftoverStacks(inspection, owners);

  const ownerUnknown = await unownedStacks(
    inspection,
    [
      { name: 'default', path: projectRoot },
      ...(await Promise.all([...owners.heldFolders].map(folderOf))),
    ],
    owners,
    selected,
  );

  // Without a listing of the seed volumes there is nothing to say about them.
  const seeds = await refusalOr(
    ListUnusedSnapshots.execute({
      docker: input.docker,
      projectId: manifest.project.id,
      own: (found) => FetchSnapshotOwners.execute({ manifest, projectRoot, snapshots: found }),
      going: [],
    }),
  );

  const unknownSnapshots = seeds instanceof Rejection ? [] : seeds.unknown;

  const oldWorkspaces = projectPath
    ? await oldFolderWorkspaces({ project: manifest.project.id, projectRoot, root: others.root })
    : undefined;

  return {
    ...refused,
    tools,
    project: {
      id: manifest.project.id,
      manifest: { valid: true, error: null },
      workspaces,
      orphans,
      ownerUnknown,
      invalidMarkers,
      ...(unknownSnapshots.length ? { unknownSnapshots } : {}),
      ...(others.shared && {
        sharedWorkspaces: {
          folder: others.root,
          checkouts: others.checkouts,
          suggested: await FetchSuggestedRoot.execute({
            manifest,
            projectRoot,
            shared: others.root,
          }),
        },
      }),
      ...(oldWorkspaces && { oldWorkspaces }),
      ...(listed instanceof Rejection && { workspacesRefusal: listed.errors[0] }),
      helpWarnings: await ListHelpWarnings.execute({ context: selected }),
      parallelTasks: parallelTasksOf(manifest.tasks),
    },
  };
}

async function checkTools(input: DoctorInput): Promise<DoctorOutput['tools']> {
  const { docker, runner, signal, directory } = input;

  return {
    docker: await tool(FetchVersion.execute({ docker })),
    compose: await tool(FetchComposeVersion.execute({ docker })),
    git: withGitFinding(
      await tool(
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
    ),
  };
}

function withGitFinding(git: DoctorOutput['tools']['docker']): DoctorOutput['tools']['git'] {
  if (!git.available) {
    return git;
  }

  const installed = parseGitVersion(git.version!);
  const minimum = minimumGitVersion;

  if (installed === null) {
    return { ...git, finding: { id: 'git_version_unreadable', minimum } };
  }

  if (!gitTooOld(installed)) {
    return git;
  }

  const unavailable = ['workspaces', 'init', 'deploys'];

  return { ...git, finding: { id: 'git_too_old', installed, minimum, unavailable } };
}

async function tool(work: Promise<ProcessOutcome>): Promise<DoctorOutput['tools']['docker']> {
  let outcome;

  try {
    outcome = await work;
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

// What each workspace's stack is, for Compose to render it; `refused` has the exit code of the
// last Compose that refused.
async function isolationOfEach(
  input: DoctorInput,
  projectRoot: string,
  folders: Folder[],
): Promise<{ workspaces: Project['workspaces']; refused: { composeExitCode?: number | null } }> {
  const workspaces: Project['workspaces'] = [];
  const refused: { composeExitCode?: number | null } = {};

  for (const { name, path } of folders) {
    const prepared = await refusalOr(prepareWorkspace(input, projectRoot, name));

    if (prepared instanceof Rejection && 'childExitCode' in prepared.fields) {
      refused.composeExitCode = prepared.fields.childExitCode as number | null;
    }

    workspaces.push({
      name,
      path,
      isolation: prepared instanceof Rejection ? prepared.errors : 'ok',
    });
  }

  return { workspaces, refused };
}

async function prepareWorkspace(
  input: DoctorInput,
  projectRoot: string,
  name: string,
): ReturnType<typeof Prepare.execute> {
  const { inspection, compose, probe } = input;

  const context = await Derive.execute({
    resolved: await Select.execute({ directory: projectRoot, workspace: name }),
    inspection,
    probe,
  });

  return Prepare.execute({ compose, context });
}

// The tasks that run as shards, with their parallel block as the manifest resolves it.
function parallelTasksOf(tasks: Manifest['tasks']): Project['parallelTasks'] {
  const parallelTasks: Project['parallelTasks'] = [];

  for (const [task, { parallel }] of Object.entries(tasks)) {
    if (parallel) {
      parallelTasks.push({ task, parallel });
    }
  }

  return parallelTasks;
}
