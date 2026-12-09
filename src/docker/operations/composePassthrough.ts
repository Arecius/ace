import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type ComposePassthroughInput = ComposeInput & { argv: string[] };

/** Runs the user's Compose arguments unchanged with the terminal attached.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ComposePassthrough = operation({
  name: 'Docker.ComposePassthrough',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, argv }: ComposePassthroughInput) {
  return compose.command({
    invocation,
    argv,
    output: 'inherit',
    stdin: 'inherit',
    timeoutMs: null,
  });
}
