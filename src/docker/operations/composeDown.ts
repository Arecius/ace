import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';
import { composeDownArgs } from '@/docker/lib/composeDownArgs.ts';

type ComposeDownInput = ComposeInput & { volumes?: boolean };

/** Takes down the stack and its orphans, optionally removing its volumes.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ComposeDown = operation({
  name: 'Docker.ComposeDown',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, volumes }: ComposeDownInput) {
  return compose.command({ invocation, argv: composeDownArgs(volumes), steps: true });
}
