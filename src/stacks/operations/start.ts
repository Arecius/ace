import { fail, toolFailure, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type StartInput = {
  context: DerivedContext;
  services: string[];
};

type StartOutput = { exitCode: number | null };

export function createStart({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation<StartInput, StartOutput>('Stacks.Start', trace, async (input) => {
    const { context, services } = input;
    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    const declared = Object.keys(prepared.data.model.services);

    if (services.length && services.some((service) => !declared.includes(service))) {
      return fail('service_unknown');
    }

    // Run `compose up` in foreground (stream) mode — no `-d`.
    // stdin/stdout/stderr are inherited through the ProcessRunner's `stream` output mode.
    const result = await compose.command({
      invocation: prepared.data,
      argv: ['up', ...services],
      stream: true,
      stdin: 'inherit',
      // Attached mode has no wall-clock deadline; it ends on child exit or cancellation.
      timeoutMs: null,
    });

    if (!result.success) {
      return result;
    }

    // Propagate the exact child exit code.
    const { exitCode } = result.data;

    if (exitCode !== 0) {
      return toolFailure('docker compose', 'compose_failed', {
        stderr: result.data.stderr,
        exitCode: result.data.exitCode,
      });
    }

    return succeed({ exitCode: 0 });
  });
}

type Compose = ReturnType<typeof createCompose>;
