import { operation } from '@/core/operation.ts';
import {
  type ComposeInput,
  type ComposeInterrupts,
  composeEnvironmentArgs,
} from '@/docker/lib/compose.ts';

type RunComposeServiceInput = ComposeInput &
  ComposeInterrupts & {
    service: string;
    command: string[];
    environment: Record<string, string>;
    labels: Record<string, string>;
    container: string;
    interactive?: boolean;
    timeoutMs: number;
    linePrefix?: string;
    until?: AbortSignal;
  };

/** Runs a one-off service container without starting dependencies and removes it at exit.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const RunComposeService = operation({
  name: 'Docker.RunComposeService',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate(input: RunComposeServiceInput) {
  const {
    compose,
    invocation,
    service,
    command,
    environment,
    labels,
    container,
    interactive,
    timeoutMs,
    linePrefix,
    until,
    beforeInterrupt,
    onInterrupt,
  } = input;

  const argv = [
    'run',
    '--rm',
    '--no-deps',
    ...(interactive ? [] : ['-T']),
    ...composeEnvironmentArgs(environment),
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    '--name',
    container,
    service,
    ...command,
  ];

  const request = { invocation, argv, beforeInterrupt, onInterrupt };

  return compose.command(
    interactive
      ? { ...request, stdin: 'inherit', output: 'inherit', timeoutMs: null }
      : { ...request, output: 'stream', timeoutMs, linePrefix, until },
  );
}
