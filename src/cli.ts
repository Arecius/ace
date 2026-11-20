import { outputTo } from '@/cli/output.ts';
import { runCli } from '@/cli/run.ts';
import { colorWanted } from '@/cli/style.ts';

if (import.meta.main) {
  const controller = new AbortController();
  const abandon = new AbortController();

  // The first signal cancels; the second also gives up what a cancel leaves running.
  const abort = () => {
    if (controller.signal.aborted) {
      abandon.abort();
    }

    controller.abort();
  };

  Deno.addSignalListener('SIGINT', abort);
  Deno.addSignalListener('SIGTERM', abort);

  try {
    const code = await runCli({
      args: Deno.args,
      cwd: Deno.cwd(),
      environment: {},
      signal: controller.signal,
      abandon: abandon.signal,
      color: {
        stdout: colorWanted(Deno.stdout.isTerminal(), (key) => Deno.env.get(key)),
        stderr: colorWanted(Deno.stderr.isTerminal(), (key) => Deno.env.get(key)),
      },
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
