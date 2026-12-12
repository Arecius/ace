import type { DefinitionChanged } from '@/workspaces/operations/up.ts';
import { formatNamedSettings } from '@/core/namedSettings.ts';
import type { StackVariant } from '@/stacks/lib/variants.ts';
import type { Style } from '@/cli/style.ts';
import {
  createdWorkspace,
  list,
  names,
  services,
  type Service,
  table,
  title,
  type View,
} from '@/cli/human/shared.ts';
import { shareLines } from '@/cli/human/share.ts';
import type { ShareStatus } from '@/stacks/operations/share/stop.ts';

type Report = {
  setup?: { cloned: string[]; environmentFiles: string[] };
  startupTasks?: string[];
};

type EndpointEntry = {
  key: string;
  url: string;
  host: string;
  wildcard?: boolean;
  proxy?: boolean;
  // Only `ace status` says it: null while the shared proxy does not route the endpoint.
  domain?: string | null;
};

function domainNote({ host, wildcard, proxy, domain }: EndpointEntry, style: Style): string {
  if (domain === undefined) {
    return wildcard ? style.dim(`*.${host}`) : '';
  }

  if (domain) {
    return style.dim(wildcard ? `${domain}, *.${domain}` : domain);
  }

  return proxy ? style.pending('not routed by the shared proxy; ace proxy up') : '';
}

function endpointLines(entries: EndpointEntry[], style: Style): string[] {
  if (!entries.length) {
    return [];
  }

  return [
    style.bold('Endpoints'),
    ...table(
      entries.map((entry) => [entry.key, style.action(entry.url), domainNote(entry, style)]),
    ),
  ];
}

// What `ace up` says when there was nothing to do.
function alreadyUp(view: View): string[] {
  const { data, style } = view;
  const running = (data.services as string[]).join(', ');
  const changed = data.definitionChanged as DefinitionChanged | undefined;

  const stale = changed
    ? [
        `The definition of ${list(changed.services)} has changed since its containers were created; ${style.action(
          changed.command,
        )} applies it.`,
      ]
    : [];

  return [
    `${title(view)} is already ${style.good(
      'up',
    )} (services: ${running}). Nothing was started and no setup or startup task ran; ${style.action(
      'ace restart',
    )} restarts it.`,
    ...stale,
  ];
}

export function renderUp(view: View): string[] {
  const { envelope, data, style } = view;

  if (data.alreadyRunning) {
    return alreadyUp(view);
  }

  const report = envelope.report as Report;
  const endpoints = (data.endpoints as EndpointEntry[] | undefined) ?? [];

  const lines = [
    `${title(view)} is ${style.good('up')}`,
    ...services(data.services as Service[], style),
    ...endpointLines(endpoints, style),
  ];

  if (data.created) {
    lines.unshift(`${createdWorkspace(String(data.workspaceName), data, style)}.`);
  }

  if (report.setup?.cloned.length) {
    lines.push(`Cloned: ${list(report.setup.cloned)}`);
  }

  if (report.setup?.environmentFiles.length) {
    lines.push(`Copied: ${style.dim(list(report.setup.environmentFiles))}`);
  }

  if (report.startupTasks?.length) {
    lines.push(`Startup tasks: ${list(report.startupTasks)}`);
  }

  return lines;
}

export function renderPlanUp(view: View): string[] {
  const { data, style } = view;
  const ports = data.ports as { key: string; port: number }[];
  const endpoints = (data.endpoints as EndpointEntry[] | undefined) ?? [];
  const setup = data.setup as { repositories: string[]; environmentFiles: string[] };

  const rows = [
    [
      style.dim('ports'),
      names(
        ports.map(({ key, port }) => `${key} → ${port}`),
        style,
      ),
    ],
    ...(endpoints.length
      ? [
          [
            style.dim('urls'),
            names(
              endpoints.map(({ key, url, host, wildcard }) =>
                wildcard
                  ? `${key} → ${style.action(url)} ${style.dim(`(*.${host})`)}`
                  : `${key} → ${style.action(url)}`,
              ),
              style,
            ),
          ],
        ]
      : []),
    [style.dim('builds'), names(data.builds as string[], style)],
    [style.dim('clone'), names(setup.repositories, style)],
    [style.dim('copy'), names(setup.environmentFiles, style)],
  ];

  return [`ace up would start: ${style.bold(list(data.runtime as string[]))}`, ...table(rows)];
}

export function renderStatus(view: View): string[] {
  const { data, style } = view;
  const variant = data.variant as StackVariant | undefined;
  const variantLabel = variant ? formatNamedSettings(variant.name, variant.set) : null;
  const endpoints = (data.endpoints as EndpointEntry[] | undefined) ?? [];

  return [
    title(view),
    ...(variantLabel !== null ? [`${style.dim('variant')} ${variantLabel}`] : []),
    ...services(data.services as Service[], style),
    ...endpointLines(endpoints, style),
    ...shareLines((data.shares as ShareStatus[] | undefined) ?? [], style),
  ];
}

export function renderDown(view: View): string[] {
  const { data, style } = view;
  const preserved = data.preservedVolumes as string[];
  const missing = data.missingVolumes as string[];
  const deleted = (data.deletedVolumes as string[] | undefined) ?? [];
  const notRemoved = (data.volumesNotRemoved as string[] | undefined) ?? [];

  const lines = [`${title(view)} is ${style.dim('down')}`];

  if (deleted.length) {
    lines.push(`Deleted volumes: ${style.dim(list(deleted))}`);
  }

  if (notRemoved.length) {
    lines.push(`${style.pending('Volumes not removed:')} ${list(notRemoved)}`);
  }

  if (preserved.length) {
    lines.push(`Kept volumes: ${style.dim(list(preserved))}`);
  }

  if (missing.length) {
    lines.push(`${style.pending('Volumes not found:')} ${list(missing)}`);
  }

  return lines;
}

export function renderOpened(view: View): string[] {
  return [`Opened ${view.style.action(String(view.data.url))}`];
}

export function renderRestarted(view: View): string[] {
  return [`Restarted ${list(view.data.services as string[])}.`];
}

export function renderStopped(view: View): string[] {
  return [`Stopped ${list(view.data.services as string[])}.`];
}

export function renderLogsNotice(view: View): string[] {
  return view.data.truncated ? [view.style.pending('(output cut at the size limit)')] : [];
}
