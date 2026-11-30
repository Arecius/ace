import { operation, reject, rejectTool } from '@/core/operation.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type LogsInput = {
  compose: Compose;
  context: DerivedContext;
  service: string | null;
  follow: boolean;
  tail: number;
};

type ValidatedLogs = { invocation: ComposeInvocation };

const finiteTimeoutMs = 120000;

// Following ends on the AbortSignal; this is the largest delay setTimeout accepts.
const followTimeoutMs = 2 ** 31 - 1;

/**
 * Stacks.Logs: streams the logs of one service, or of all, to the terminal.
 *
 * @returns What was asked for, and whether the captured output was cut.
 * @error `arguments_invalid`: `tail` is not a whole number from zero up.
 * @error `service_unknown`: the service is not in the Compose model.
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 */
export const Logs = operation({
  name: 'Stacks.Logs',
  validate,
  process,
});

async function validate({ compose, context, service, tail }: LogsInput): Promise<ValidatedLogs> {
  if (!Number.isInteger(tail) || tail < 0) {
    return reject('arguments_invalid');
  }

  const invocation = await compose.prepare({ context });

  if (service && !invocation.model.services[service]) {
    return reject('service_unknown');
  }

  return { invocation };
}

async function process(input: LogsInput, { invocation }: ValidatedLogs) {
  const { compose, service, follow, tail } = input;

  const argv = [
    'logs',
    ...(follow ? ['--follow'] : []),
    '--tail',
    String(tail),
    ...(service ? [service] : []),
  ];

  const result = await compose.command({
    invocation,
    argv,
    stream: true,
    timeoutMs: follow ? followTimeoutMs : finiteTimeoutMs,
  });

  if (!processSucceeded(result)) {
    return rejectTool('docker compose', 'compose_failed', result, {
      childExitCode: result.exitCode,
    });
  }

  return { service, follow, tail, truncated: result.truncated };
}
