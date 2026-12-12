import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type RestartComposeServicesInput = ComposeInput & { services: string[] };

/** Restarts the selected services without recreating them.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const RestartComposeServices = operation({
  name: 'Docker.RestartComposeServices',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, services }: RestartComposeServicesInput) {
  return compose.command({ invocation, argv: ['restart', ...services], steps: true });
}
