import { outputTo } from '@/cli/output.ts';
import { runCli } from '@/cli/run.ts';
import { colorWanted } from '@/cli/style.ts';

type Interrupts = { controller: AbortController; abandon: AbortController };

// The first signal cancels; the second also gives up what a cancel leaves running.
function interrupt({ controller, abandon }: Interrupts): void {
  if (controller.signal.aborted) {
    abandon.abort();
  }

  controller.abort();
}

function colorOn(stream: { isTerminal(): boolean }): boolean {
  return colorWanted(stream.isTerminal(), (key) => Deno.env.get(key));
}

async function main(): Promise<void> {
  const interrupts = { controller: new AbortController(), abandon: new AbortController() };
  const abort = interrupt.bind(null, interrupts);

  Deno.addSignalListener('SIGINT', abort);
  Deno.addSignalListener('SIGTERM', abort);

  try {
    const code = await runCli({
      args: Deno.args,
      cwd: Deno.cwd(),
      environment: {},
      signal: interrupts.controller.signal,
      abandon: interrupts.abandon.signal,
      color: { stdout: colorOn(Deno.stdout), stderr: colorOn(Deno.stderr) },
      stdout: outputTo(Deno.stdout),
      stderr: outputTo(Deno.stderr),
      ...(Deno.stderr.isTerminal() && Deno.env.get('TERM') !== 'dumb'
        ? { working: { afterMs: 400, everyMs: 100 } }
        : {}),
    });

    Deno.exitCode = code;
  } finally {
    Deno.removeSignalListener('SIGINT', abort);
    Deno.removeSignalListener('SIGTERM', abort);
  }
}

if (import.meta.main) {
  await main();
}
