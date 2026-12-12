import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type StopComposeServicesInput = ComposeInput & { services: string[] };

/** Stops the selected services.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const StopComposeServices = operation({
  name: 'Docker.StopComposeServices',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, services }: StopComposeServicesInput) {
  return compose.command({ invocation, argv: ['stop', ...services], steps: true });
}
