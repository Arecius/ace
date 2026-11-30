import type { RejectionError } from '@/core/operation.ts';
import type { ImportOutput } from '@/volumes/operations/import.ts';
import type { PruneImagesOutput } from '@/stacks/operations/pruneImages.ts';
import type { Style } from '@/cli/style.ts';
import { errorText, table, type View } from '@/cli/human/shared.ts';

// Why a volume cannot be copied, in the words a person reads in the import plan. The full
// explanation of each identifier is what a refused import prints.
const volumeProblemText: Record<string, string> = {
  volume_source_missing: 'no old volume matches this one',
  volume_copy_image_missing: 'the service image is not on this machine',
  volume_in_use: 'a container uses it',
  volume_not_empty: 'the workspace volume already holds other data',
  disk_space_insufficient: 'not enough free disk',
};

function volumeProblem(error: RejectionError): string {
  return volumeProblemText[error.id] ?? errorText(error);
}

export function renderImagesPruned(view: View): string[] {
  const { data } = view;
  const { removed, freedBytes, dryRun, decisions } = data as unknown as PruneImagesOutput;

  return [
    dryRun
      ? 'Image prune dry run (nothing removed).'
      : `Removed tags from ${removed.length} images (${freedBytes} bytes freed).`,
    ...decisions.map(
      ({ id, tags, decision, reason, sizeBytes, command }) =>
        `  ${decision} ${id} ${sizeBytes} bytes ${reason}: ${tags.join(', ')}${command ? `\n    Manual review: ${command}` : ''}`,
    ),
  ];
}

function megabytes(kb: number | null): string {
  return kb === null ? '' : `${Math.ceil(kb / 1024)} MB`;
}

// What happened to one volume, or what would.
function volumeState(volume: ImportOutput['volumes'][number], output: ImportOutput, style: Style) {
  const { applied, copied, removed, notRemoved, keptSources } = output;

  if (removed.includes(volume.source ?? '')) {
    return style.good('moved');
  }

  if (notRemoved.includes(volume.source ?? '')) {
    return style.pending('copied, old volume not deleted');
  }

  if (keptSources.includes(volume.source ?? '')) {
    return style.pending('already copied, old volume kept (not checked by this run)');
  }

  if (copied.includes(volume.target)) {
    return style.good('copied');
  }

  if (volume.imported) {
    return style.dim('already copied');
  }

  if (volume.problem) {
    return style.bad(volumeProblem(volume.problem));
  }

  return applied ? '' : style.dim('would copy');
}

export function renderVolumesImported(view: View): string[] {
  const { data, style } = view;
  const output = data as unknown as ImportOutput;
  const { volumes, unmatched, applied, problems, neededKb, freeKb } = output;

  return [
    style.bold(applied ? 'Volumes imported' : 'Volume import plan (nothing copied)'),
    ...table(
      volumes.map((volume) => [
        volume.source ?? style.dim('(no source)'),
        '->',
        volume.target,
        megabytes(volume.usedKb),
        volumeState(volume, output, style),
      ]),
    ),
    ...(unmatched.length ? [style.dim(`Not taken by any volume: ${unmatched.join(', ')}`)] : []),
    ...(applied ? [] : [style.dim(`Needs ${megabytes(neededKb)}, free ${megabytes(freeKb)}.`)]),
    ...(!applied && problems.length
      ? [style.bad(`Refused: ${problems.map(volumeProblem).join(', ')}`)]
      : []),
  ];
}
