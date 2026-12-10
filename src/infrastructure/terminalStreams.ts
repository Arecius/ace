type Streams = { json: boolean; outputIsTerminal: boolean; errorsAreTerminal: boolean };

// The task takes the terminal only when both streams are the terminal and it writes them itself.
// Output that passes through Ace keeps Ace in the foreground, because with `stty tostop` it would
// be stopped on its first write from outside it. /dev/tty does not open for such a task.
export function writesTerminalItself({
  json,
  outputIsTerminal,
  errorsAreTerminal,
}: Streams): boolean {
  return !json && outputIsTerminal && errorsAreTerminal;
}
