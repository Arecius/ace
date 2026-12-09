import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type ComposeRestartInput = ComposeInput & { services: string[] };

/** Restarts the selected services without recreating them.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ComposeRestart = operation({
  name: 'Docker.ComposeRestart',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, services }: ComposeRestartInput) {
  return compose.command({ invocation, argv: ['restart', ...services], steps: true });
}
