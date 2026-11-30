import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type StartInput = {
  compose: Compose;
  context: DerivedContext;
  services: string[];
};

type StartOutput = { exitCode: number | null };

type ValidatedStart = { invocation: ComposeInvocation };

/**
 * Stacks.Start: runs `compose up` attached to the terminal for the named services, or for all.
 *
 * @returns The exit code of Compose, always 0.
 * @error `service_unknown`: a named service is not in the Compose model.
 * @error `compose_failed`: Compose ended with another exit code, which goes in the field
 *   `childExitCode`.
 */
export const Start = operation({
  name: 'Stacks.Start',
  validate,
  process,
});

async function validate({ compose, context, services }: StartInput): Promise<ValidatedStart> {
  const invocation = await compose.prepare({ context });
  const declared = Object.keys(invocation.model.services);

  if (services.some((service) => !declared.includes(service))) {
    return reject('service_unknown');
  }

  return { invocation };
}

async function process(input: StartInput, loaded: ValidatedStart): Promise<StartOutput> {
  const { compose, services } = input;
  const { invocation } = loaded;

  // Foreground (stream) mode, no `-d`: stdin, stdout and stderr are inherited through the
  // ProcessRunner's `stream` output mode.
  const result = await compose.command({
    invocation,
    argv: ['up', ...services],
    stream: true,
    stdin: 'inherit',
    // Attached mode has no wall-clock deadline; it ends on child exit or cancellation.
    timeoutMs: null,
  });

  if (result.exitCode !== 0) {
    return rejectTool(
      'docker compose',
      'compose_failed',
      { stderr: result.stderr, exitCode: result.exitCode },
      { childExitCode: result.exitCode },
    );
  }

  return { exitCode: 0 };
}
