import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type ComposeStopInput = ComposeInput & { services: string[] };

/** Stops the selected services.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ComposeStop = operation({
  name: 'Docker.ComposeStop',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, services }: ComposeStopInput) {
  return compose.command({ invocation, argv: ['stop', ...services], steps: true });
}
