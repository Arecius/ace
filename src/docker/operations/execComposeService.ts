import { operation } from '@/core/operation.ts';
import { type ComposeInput, composeEnvironmentArgs } from '@/docker/lib/compose.ts';

type ExecComposeServiceInput = ComposeInput & {
  service: string;
  command: string[];
  environment: Record<string, string>;
  interactive?: boolean;
  stdin?: 'closed' | 'inherit';
  timeoutMs: number;
  linePrefix?: string;
  until?: AbortSignal;
};

/** Executes a command in a running service container.
 * @returns The process outcome.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ExecComposeService = operation({
  name: 'Docker.ExecComposeService',
  validate,
  process(_input, outcome) {
    return outcome;
  },
});

function validate(input: ExecComposeServiceInput) {
  const {
    compose,
    invocation,
    service,
    command,
    environment,
    interactive,
    stdin,
    timeoutMs,
    linePrefix,
    until,
  } = input;

  const argv = [
    'exec',
    ...(interactive ? [] : ['-T']),
    ...composeEnvironmentArgs(environment),
    service,
    ...command,
  ];

  return compose.command(
    interactive
      ? { invocation, argv, stdin: 'inherit', output: 'inherit', timeoutMs: null }
      : { invocation, argv, stdin, output: 'stream', timeoutMs, linePrefix, until },
  );
}
