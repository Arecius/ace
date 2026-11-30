import { operation, rejectTool } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type ComposeCommandInput = { compose: Compose; context: DerivedContext; argv: string[] };

/**
 * Stacks.Compose: any Compose command on this workspace's stack. Ace gives the project name, files
 * and environment, and the terminal goes to Compose, as `docker compose` would have it.
 *
 * @returns The exit code of Compose, always 0.
 * @error `compose_command_failed`: Compose ended with another exit code, which goes in the field
 *   `childExitCode`.
 */
export const ComposeCommand = operation({
  name: 'Stacks.Compose',
  validate,
  process,
});

function validate({ compose, context }: ComposeCommandInput): Promise<ComposeInvocation> {
  return compose.prepare({ context });
}

async function process({ compose, argv }: ComposeCommandInput, invocation: ComposeInvocation) {
  const ran = await compose.command({
    invocation,
    argv,
    output: 'inherit',
    stdin: 'inherit',
    timeoutMs: null,
  });

  if (ran.exitCode !== 0) {
    return rejectTool(
      'docker compose',
      'compose_command_failed',
      { stderr: '', exitCode: ran.exitCode },
      { childExitCode: ran.exitCode },
    );
  }

  return { exitCode: 0 };
}
