import { failWithDetails, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type ComposeCommandInput = { context: DerivedContext; argv: string[] };

// Any Compose command on this workspace's stack: Ace gives the project name, files and
// environment, and the terminal goes to Compose, as `docker compose` would have it.
export function createComposeCommand({ compose, trace }: { compose: Compose; trace: Trace }) {
  const { report } = trace;

  return operation<ComposeCommandInput, { exitCode: number }>(
    'Stacks.Compose',
    trace,
    async ({ context, argv }) => {
      const prepared = await compose.prepare({ context });

      if (!prepared.success) {
        return prepared;
      }

      const ran = await compose.command({
        invocation: prepared.data,
        argv,
        output: 'inherit',
        stdin: 'inherit',
        timeoutMs: null,
      });

      if (!ran.success) {
        return ran;
      }

      if (ran.data.exitCode !== 0) {
        report.childExitCode = ran.data.exitCode;

        return failWithDetails(
          'compose_command_failed',
          { stderr: '', exitCode: ran.data.exitCode },
          'docker compose',
        );
      }

      return succeed({ exitCode: 0 });
    },
  );
}
