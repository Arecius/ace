import { operation } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';

type AttachComposeServiceInput = ComposeInput & { service: string; index: number | null };

/** Attaches the terminal to the selected service container until it detaches or exits.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const AttachComposeService = operation({
  name: 'Docker.AttachComposeService',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({ compose, invocation, service, index }: AttachComposeServiceInput) {
  return compose.command({
    invocation,
    argv: ['attach', ...(index === null ? [] : ['--index', String(index)]), service],
    output: 'inherit',
    stdin: 'inherit',
    timeoutMs: null,
  });
}
