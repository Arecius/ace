import { runCli } from '@/cli/run.ts';
import { stateDirectory } from '@/infrastructure/state.ts';

if (import.meta.main) {
  const controller = new AbortController();

  const abort = () => {
    controller.abort();
  };

  Deno.addSignalListener('SIGINT', abort);
  Deno.addSignalListener('SIGTERM', abort);

  try {
    const code = await runCli({
      args: Deno.args,
      cwd: Deno.cwd(),
      stateDirectory: stateDirectory(),
      environment: {
        ACE_PROJECT: Deno.env.get('ACE_PROJECT'),
        ACE_WORKSPACE: Deno.env.get('ACE_WORKSPACE'),
      },
      signal: controller.signal,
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
  }
}
