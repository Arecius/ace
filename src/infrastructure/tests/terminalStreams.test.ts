import { assertEquals } from '@std/assert';
import { writesTerminalItself } from '@/infrastructure/terminalStreams.ts';
import { foregroundOnTerminal } from '@/infrastructure/process/terminal.ts';

Deno.test(
  'an ops task writes the terminal itself only when both streams are the terminal and no JSON is asked',
  () => {
    const cases = [
      { json: false, outputIsTerminal: true, errorsAreTerminal: true },
      { json: true, outputIsTerminal: true, errorsAreTerminal: true },
      { json: false, outputIsTerminal: false, errorsAreTerminal: true },
      { json: false, outputIsTerminal: true, errorsAreTerminal: false },
    ];

    assertEquals(cases.map(writesTerminalItself), [true, false, false, false]);
  },
);

Deno.test('Ace is not the foreground job of a terminal it has no input from', async () => {
  assertEquals(await foregroundOnTerminal(() => false), false);
});
