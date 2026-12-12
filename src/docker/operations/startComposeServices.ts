import { operation } from '@/core/operation.ts';
import { type ComposeInput, tryCompose } from '@/docker/lib/compose.ts';

type StartComposeServicesInput = ComposeInput & {
  services: string[];
  detached: boolean;
  wait?: boolean;
  steps?: boolean;
  bestEffort?: boolean;
};

/** Starts the selected services in the foreground or in the background.
 * @returns The process outcome, or null if a best-effort invocation was interrupted or refused before exit.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const StartComposeServices = operation({
  name: 'Docker.StartComposeServices',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate({
  compose,
  invocation,
  services,
  detached,
  wait,
  steps,
  bestEffort,
}: StartComposeServicesInput) {
  const request = {
    invocation,
    argv: ['up', ...(detached ? ['-d'] : []), ...(wait ? ['--wait'] : []), ...services],
    steps,
    ...(detached ? {} : { output: 'stream' as const, stdin: 'inherit' as const, timeoutMs: null }),
  };

  return bestEffort ? tryCompose(compose, request) : compose.command(request);
}
