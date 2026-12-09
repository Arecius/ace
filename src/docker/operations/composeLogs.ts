import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type ComposeLogsInput = ComposeInput & {
  service?: string | null;
  follow: boolean;
  tail: number;
  timeoutMs: number;
};

/** Streams logs for the selected service or the entire stack.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ComposeLogs = operation({
  name: 'Docker.ComposeLogs',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, service, follow, tail, timeoutMs }: ComposeLogsInput) {
  return compose.command({
    invocation,
    argv: [
      'logs',
      ...(follow ? ['--follow'] : []),
      '--tail',
      String(tail),
      ...(service ? [service] : []),
    ],
    output: 'stream',
    timeoutMs,
  });
}
