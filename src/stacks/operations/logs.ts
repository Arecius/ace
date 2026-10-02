import { fail, toolFailure, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type LogsInput = {
  context: DerivedContext;
  service: string | null;
  follow: boolean;
  tail: number;
};

type LogsOutput = { service: string | null; follow: boolean; tail: number; truncated: boolean };

const finiteTimeoutMs = 120000;

// Following ends on the AbortSignal; this is the largest delay setTimeout accepts.
const followTimeoutMs = 2 ** 31 - 1;

function validate({ tail }: LogsInput): string[] {
  const errors: string[] = [];

  if (!Number.isInteger(tail) || tail < 0) {
    errors.push('arguments_invalid');
  }

  return errors;
}

export function createLogs({ compose, trace }: { compose: Compose; trace: Trace }) {
  const { report } = trace;

  return operation<LogsInput, LogsOutput>('Stacks.Logs', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const { context, service, follow, tail } = input;
    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    if (service && !prepared.data.model.services[service]) {
      return fail('service_unknown');
    }

    const argv = [
      'logs',
      ...(follow ? ['--follow'] : []),
      '--tail',
      String(tail),
      ...(service ? [service] : []),
    ];

    const result = await compose.command({
      invocation: prepared.data,
      argv,
      stream: true,
      timeoutMs: follow ? followTimeoutMs : finiteTimeoutMs,
    });

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return toolFailure('docker compose', 'compose_failed', result.data);
    }

    return succeed({ service, follow, tail, truncated: result.data.truncated });
  });
}
