import type { Debugger } from '@/stacks/lib/debuggers.ts';
import type { DebugFetchOutput } from '@/stacks/operations/debug/fetch.ts';
import { table, title, type View } from '@/cli/human/shared.ts';
import type { Style } from '@/cli/style.ts';

function stateOf({ running, variant, variantActive }: Debugger, style: Style): string {
  if (variant !== null && !variantActive) {
    return style.pending(`needs ace up --variant ${variant}`);
  }

  return running ? style.good('running') : style.dim('not running');
}

function addressOf({ address, listening }: Debugger, style: Style): string {
  if (!address) {
    return '';
  }

  const text = style.action(`${address.host}:${address.port}`);

  return listening === false ? `${text} ${style.pending('(nothing listens)')}` : text;
}

// `ace debug`: each declared debugger, how it is reached and whether it can be now.
export function renderDebuggers(view: View): string[] {
  const { data, style } = view;
  const { debuggers } = data as unknown as DebugFetchOutput;

  if (!debuggers.length) {
    return [`${title(view)} declares no debugger: add a ${style.bold('debug:')} block to ace.yaml`];
  }

  const terminals = debuggers.filter(({ terminal }) => terminal);

  return [
    `${title(view)} debuggers`,
    ...table(
      debuggers.map((entry) => [
        entry.service,
        stateOf(entry, style),
        entry.terminal ? 'terminal' : '',
        addressOf(entry, style),
      ]),
    ),
    ...(terminals.length
      ? [
          style.dim(
            `ace debug ${terminals[0].service}, run on a terminal, attaches to the service's terminal.`,
          ),
        ]
      : []),
  ];
}

export function renderDetached(view: View): string[] {
  const { data, style } = view;

  return data.running
    ? [`Left the terminal of ${data.service}; it keeps running.`]
    : [style.pending(`${data.service} is no longer running. ace up starts it again.`)];
}
