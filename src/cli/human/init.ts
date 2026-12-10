import type { ComposeEdit } from '@/projects/lib/initDraft.ts';
import type { InitPlan, InitVolume } from '@/projects/operations/planInit.ts';
import type { Notice } from '@/core/notice.ts';
import type { Style } from '@/cli/style.ts';
import type { View } from '@/cli/human/shared.ts';
import { renderNotice } from '@/cli/notices.ts';

function editLines(edits: ComposeEdit[], style: Style): string[] {
  if (!edits.length) {
    return [];
  }

  const files = [...new Set(edits.map(({ file }) => file))].join(', ');

  return [
    '',
    style.bold(`Change ${files} before ace up (Ace never edits it):`),
    "Ace refuses the stack until then, as a second copy cannot share a fixed host port or a container's name.",
    ...edits.flatMap((edit) => editBlock(edit, style)),
  ];
}

function editBlock(edit: ComposeEdit, style: Style): string[] {
  const { file, service, line, old, reason } = edit;
  const where = line === null ? `${file} (${service})` : `${file}:${line} (${service})`;
  const what = reason === 'container_name' ? 'remove the line' : 'publish through the variable';

  if (old === null) {
    const instead =
      reason === 'container_name'
        ? 'remove its container_name'
        : `write this port entry in place of the one it has`;

    return [`  ${where}: ${instead}`, ...(edit.new ? [`    ${style.good(`+ ${edit.new}`)}`] : [])];
  }

  return [
    `  ${where}: ${what}`,
    `    ${style.bad(`- ${old}`)}`,
    ...(edit.new === null
      ? []
      : edit.new.split('\n').map((added) => `    ${style.good(`+ ${added}`)}`)),
  ];
}

function noteLines(notes: Notice[], style: Style): string[] {
  return notes.length
    ? ['', style.bold('Notes:'), ...notes.map((note) => `  - ${renderNotice(note)}`)]
    : [];
}

function volumeLines(volumes: InitVolume[], style: Style): string[] {
  if (!volumes.length) {
    return [];
  }

  return [
    '',
    style.bold('Volumes:'),
    ...volumes.map(({ name, scope, seeded }) => {
      const chosen = seeded ? 'seeded from default' : 'not seeded';

      return `  ${name}: ${chosen}${scope === 'external' ? ' (external)' : ''}`;
    }),
  ];
}

export function renderInit(view: View): string[] {
  const { data, style } = view;
  const { manifestPath, projectId, edits, volumes, notes } = data as unknown as InitPlan;

  return [
    `Wrote ace.yaml for ${style.bold(projectId)}: ${manifestPath}`,
    ...volumeLines(volumes, style),
    ...editLines(edits, style),
    ...noteLines(notes, style),
    '',
    `Next: ${style.action('ace up')}, then ${style.action('ace up -w <name>')} for a second copy.`,
  ];
}

export function renderPlanInit(view: View): string[] {
  const { data, style } = view;
  const { manifestPath, projectId, manifest, edits, notes } = data as unknown as InitPlan;

  return [
    `ace.yaml for ${style.bold(projectId)}, not written (ace init writes it to ${manifestPath}):`,
    ...manifest
      .trimEnd()
      .split('\n')
      .map((line) => `  ${line}`),
    ...editLines(edits, style),
    ...noteLines(notes, style),
  ];
}
