import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';
import { composeDownArgs } from '@/docker/lib/composeDownArgs.ts';

type RemoveComposeProjectInput = ComposeInput & { volumes?: boolean };

/** Takes down the stack and its orphans, optionally removing its volumes.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const RemoveComposeProject = operation({
  name: 'Docker.RemoveComposeProject',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, volumes }: RemoveComposeProjectInput) {
  return compose.command({ invocation, argv: composeDownArgs(volumes), steps: true });
}
