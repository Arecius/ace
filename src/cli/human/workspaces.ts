import type { PrunedStack, PruneOutput } from '@/workspaces/operations/prune.ts';
import type { Style } from '@/cli/style.ts';
import {
  createdWorkspace,
  type Data,
  list,
  paintState,
  table,
  type View,
} from '@/cli/human/shared.ts';
import { unknownSnapshotLine } from './snapshots.ts';

export function renderWorkspaces(view: View): string[] {
  const { data, style } = view;

  return table(
    (data as unknown as Data[]).map(({ name, stack, path }) => [
      style.bold(String(name)),
      paintState(String(stack), null, style),
      style.dim(String(path)),
    ]),
  );
}

export function renderCreated(view: View): string[] {
  const { data, style } = view;
  const name = style.bold(String(data.name));
  const folder = style.dim(String(data.workspaceRoot));

  return [
    data.created
      ? `${createdWorkspace(String(data.name), data, style)} at ${folder}`
      : `Workspace ${name} already exists at ${folder}`,
  ];
}

export function renderRemoved(view: View): string[] {
  const { data, style } = view;
  const branches = data.branchesLeft as { repository: string; branch: string }[];
  const volumes = data.volumes as string[];
  const notRemoved = (data.volumesNotRemoved as string[] | undefined) ?? [];

  const lines = [`Removed workspace ${style.bold(String(data.name))}.`];

  if (volumes.length) {
    lines.push(`Deleted volumes: ${list(volumes)}`);
  }

  if (notRemoved.length) {
    lines.push(`${style.pending('Volumes not removed:')} ${list(notRemoved)}`);
  }

  for (const { repository, branch } of branches) {
    lines.push(`Kept branch ${style.bold(branch)} in ${repository}.`);
  }

  return lines;
}

// What was taken from a stack that was pruned: `2 container(s), volumes a, b`.
function prunedParts(stack: PrunedStack): string {
  const { containers, networks, volumes, images } = stack;

  return [
    containers.length ? `${containers.length} container(s)` : '',
    networks.length ? `${networks.length} network(s)` : '',
    volumes.length ? `volumes ${list(volumes)}` : '',
    images.length ? `images ${list(images)}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

function prunedLines(stack: PrunedStack, style: Style): string[] {
  const { composeProject, keptVolumes = [] } = stack;

  return [
    `Removed ${style.bold(composeProject)}: ${style.dim(prunedParts(stack))}`,
    ...(keptVolumes.length
      ? [`  Kept volumes ${list(keptVolumes)}; ace workspace prune --volumes removes them.`]
      : []),
  ];
}

export function renderPruned(view: View): string[] {
  const { data, style } = view;
  const pruned = data as unknown as PruneOutput;
  const { stacks, skipped = [], onlyVolumes = [], snapshots = [], unknownSnapshots = [] } = pruned;
  const found = stacks.length || snapshots.length;

  if (!found && !skipped.length && !onlyVolumes.length && !unknownSnapshots.length) {
    return ['Nothing to prune.'];
  }

  const notes = skipped.map(
    (composeProject) =>
      `${style.pending('Left alone, it changed since the listing:')} ${composeProject}`,
  );

  const notRemoved = (data.volumesNotRemoved as string[] | undefined) ?? [];

  return [
    ...(found ? [] : ['Nothing to prune.']),
    ...stacks.flatMap((stack) => prunedLines(stack, style)),
    ...(snapshots.length ? [`Removed seed snapshots: ${list(snapshots)}`] : []),
    ...unknownSnapshots.map(unknownSnapshotLine),
    ...onlyVolumes.map(
      ({ composeProject, volumes }) =>
        `${style.pending('Only volumes, kept:')} ${composeProject} (${list(volumes)}); use --volumes to remove them.`,
    ),
    ...notes,
    ...(notRemoved.length ? [`${style.pending('Volumes not removed:')} ${list(notRemoved)}`] : []),
  ];
}
