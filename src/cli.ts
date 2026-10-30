import { runCli } from '@/cli/run.ts';
import { colorWanted } from '@/cli/style.ts';

if (import.meta.main) {
  const controller = new AbortController();

  const abort = () => {
    controller.abort();
  };

  Deno.addSignalListener('SIGINT', abort);
  Deno.addSignalListener('SIGTERM', abort);
  // A deploy script has its own session, so a closed terminal reaches it only through Ace.
  Deno.addSignalListener('SIGHUP', abort);

  try {
    const code = await runCli({
      args: Deno.args,
      cwd: Deno.cwd(),
      environment: {},
      signal: controller.signal,
      color: {
        stdout: colorWanted(Deno.stdout.isTerminal(), (key) => Deno.env.get(key)),
        stderr: colorWanted(Deno.stderr.isTerminal(), (key) => Deno.env.get(key)),
      },
      stdout: (output) => {
        Deno.stdout.writeSync(new TextEncoder().encode(output));
      },
      stderr: (output) => {
        Deno.stderr.writeSync(new TextEncoder().encode(output));
      },
    });

    Deno.exitCode = code;
  } finally {
    Deno.removeSignalListener('SIGINT', abort);
    Deno.removeSignalListener('SIGTERM', abort);
    Deno.removeSignalListener('SIGHUP', abort);
  }
}
