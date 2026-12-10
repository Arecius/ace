import type { UnknownSnapshot } from '@/volumes/operations/listUnusedSnapshots.ts';
import type { GitFinding } from '@/diagnostics/doctorOutput.ts';
import type { RejectionError } from '@/core/operation.ts';
import type { HelpWarning } from '@/deploys/lib/opsChecks.ts';
import type { Parallel } from '@/projects/schemas.ts';
import type { Style } from '@/cli/style.ts';
import { oldWorkspacesLine } from '@/cli/notices.ts';
import { describeParallel, errorText, list, table, type View } from '@/cli/human/shared.ts';
import { unknownSnapshotLine } from './snapshots.ts';

type Orphan = {
  composeProject: string;
  containers: number;
  command: string;
  volumes: string[];
  deleteDataCommand: string | null;
};

type OwnerUnknown = {
  composeProject: string;
  volumes: string[];
  networks: string[];
  measured: string | null;
};

type DoctorProject = {
  id: string | null;
  manifest: { valid: boolean; error: RejectionError | null };
  workspaces: { name: string; path: string; isolation: 'ok' | RejectionError[] }[];
  orphans: Orphan[];
  ownerUnknown: OwnerUnknown[];
  unknownSnapshots?: UnknownSnapshot[];
  invalidMarkers: { folder: string; error: RejectionError }[];
  sharedWorkspaces?: { folder: string; checkouts: string[]; suggested: string };
  oldWorkspaces?: { folder: string; workspaces: string[] };
  workspacesRefusal?: RejectionError;
  helpWarnings: HelpWarning[];
  parallelTasks: { task: string; parallel: Parallel }[];
};

type DoctorTools = Record<
  string,
  {
    available: boolean;
    version: string | null;
    message: string | RejectionError | null;
    finding?: GitFinding;
  }
>;

type Doctor = { tools: DoctorTools; project: null | DoctorProject };

function toolRows(tools: DoctorTools, style: Style): string[] {
  return table(
    Object.entries(tools).map(([name, tool]) => [
      name,
      tool.available
        ? style.good(tool.version?.replace(/^git version /, '') ?? 'available')
        : style.bad(`missing: ${errorText(tool.message)}`.trim()),
    ]),
  );
}

function workspaceLines(workspaces: DoctorProject['workspaces'], style: Style): string[] {
  if (!workspaces.length) {
    return [];
  }

  return [
    style.bold('Workspaces'),
    ...table(
      workspaces.map(({ name, isolation, path }) => [
        name,
        isolation === 'ok' ? style.good('ok') : style.bad(isolation.map(errorText).join(', ')),
        style.dim(path),
      ]),
    ),
  ];
}

function orphanLines(orphan: Orphan, style: Style): string[] {
  const heading = style.pending('Stack without a workspace folder:');

  return [
    `${heading} ${orphan.composeProject} (${orphan.containers} containers)`,
    `  remove it: ${style.action(orphan.command)}`,
    ...(orphan.volumes.length ? [`  its volumes: ${list(orphan.volumes)}`] : []),
    ...(orphan.deleteDataCommand
      ? [`  delete their data: ${style.bad(orphan.deleteDataCommand)}`]
      : []),
  ];
}

function ownerUnknownLines(stack: OwnerUnknown, style: Style): string[] {
  const heading = style.pending('Stack whose owner is unknown:');

  const held = [
    stack.volumes.length ? `volumes ${list(stack.volumes)}` : '',
    stack.networks.length ? `networks ${list(stack.networks)}` : '',
  ].filter(Boolean);

  return [
    `${heading} ${stack.composeProject} (${held.join(', ')})`,
    `  ${style.dim(
      stack.measured
        ? `Created on ${stack.measured.slice(0, 10)} UTC (newest of these) and no container uses it. Ace cannot tell whose it is.`
        : 'Docker gave no creation date, and no container uses it. Ace cannot tell whose it is.',
    )}`,
    `  remove it with: ${style.action(`ace workspace prune${stack.volumes.length ? ' --volumes' : ''}`)}`,
  ];
}

function parallelTaskLines(tasks: DoctorProject['parallelTasks'], style: Style): string[] {
  if (!tasks?.length) {
    return [];
  }

  return [
    style.bold('Parallel tasks'),
    ...table(tasks.map(({ task, parallel }) => [task, describeParallel(parallel)])),
  ];
}

function warningLine(warning: HelpWarning, style: Style): string {
  const { environment, task, script, problem } = warning;

  const said = {
    no_help: `${script} has no help header`,
    unreadable: `${script} cannot be read`,
    no_summary: `${environment} ${task} has no summary`,
  }[problem];

  return `${style.pending('Warning:')} ${said}`;
}

// What the project says about itself: its manifest, workspaces, stacks nobody owns and warnings.
function sharedLines(shared: DoctorProject['sharedWorkspaces'], style: Style): string[] {
  if (!shared) {
    return [];
  }

  const { folder, checkouts, suggested } = shared;

  return [
    `${style.bad('Shared workspaces folder')} ${folder}: also used by ${checkouts.join(', ')}.`,
    `  Give this checkout its own with git config ace.workspacesRoot ${suggested}, or, where it is in no Git repository, with workspaces.root in its ace.yaml. Remove any workspace this checkout has in the old folder first.`,
  ];
}

function oldLines(old: DoctorProject['oldWorkspaces'], style: Style): string[] {
  return old ? [style.pending(oldWorkspacesLine(old.folder, old.workspaces))] : [];
}

function projectLines(project: DoctorProject, style: Style): string[] {
  const manifest = project.manifest.valid
    ? style.good('valid')
    : style.bad(`invalid: ${errorText(project.manifest.error)}`);

  return [
    style.bold(`Project ${project.id ?? '(unknown)'}`),
    `  ace.yaml: ${manifest}`,
    ...workspaceLines(project.workspaces, style),
    ...project.orphans.flatMap((orphan) => orphanLines(orphan, style)),
    ...project.ownerUnknown.flatMap((stack) => ownerUnknownLines(stack, style)),
    ...(project.unknownSnapshots ?? []).map(unknownSnapshotLine),
    ...parallelTaskLines(project.parallelTasks, style),
    ...(project.workspacesRefusal
      ? [
          `${style.bad('Workspaces could not be listed:')} ${errorText(project.workspacesRefusal)}; stacks without a workspace were not looked for`,
        ]
      : []),
    ...project.invalidMarkers.map(
      (marker) =>
        `${style.bad('Bad workspace marker')} in ${marker.folder}: ${errorText(marker.error)}`,
    ),
    ...sharedLines(project.sharedWorkspaces, style),
    ...oldLines(project.oldWorkspaces, style),
    ...project.helpWarnings.map((warning) => warningLine(warning, style)),
  ];
}

function gitLines(finding: GitFinding | undefined, style: Style): string[] {
  if (!finding) {
    return [];
  }

  if (finding.id === 'git_version_unreadable') {
    return [
      style.pending(`Ace could not read the version of Git. It needs ${finding.minimum} or later.`),
    ];
  }

  const { installed, minimum } = finding;

  return [
    style.bad(
      `Git ${installed} is older than ${minimum}, the oldest Ace works with. Update Git: until then workspaces, ace init in a repository and deploys are refused.`,
    ),
  ];
}

export function renderDoctor(view: View): string[] {
  const { data, style } = view;
  const { tools, project } = data as unknown as Doctor;
  const rows = toolRows(tools, style);
  const lines = [style.bold('Tools'), ...rows, ...gitLines(tools.git?.finding, style)];

  if (!project) {
    return [...lines, style.dim('Not inside a project.')];
  }

  return [...lines, ...projectLines(project, style)];
}

export function renderSkill(view: View): string[] {
  const { data, style } = view;
  const destinations = data.destinations as { agent: string; path: string; status: string }[];

  return [
    style.bold('Ace skill'),
    ...table(
      destinations.map(({ agent, path, status }) => [
        agent,
        status === 'unchanged' ? style.dim(status) : style.good(status),
        style.dim(path),
      ]),
    ),
  ];
}
