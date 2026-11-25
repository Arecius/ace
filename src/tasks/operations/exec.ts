import { operation, reject, Rejection, unwrap, attempt } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { environmentArguments } from '@/tasks/lib/environment.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { type ComposeInvocation } from '@/infrastructure/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type Invocation = Omit<ComposeInvocation, 'model'>;

// Where the command runs: a Compose invocation already prepared (a task's), or the workspace,
// which is prepared here and must declare the service.
type Target = { invocation: Invocation; composeProject: string } | { context: DerivedContext };

type ExecInput = Target & {
  service: string;
  argv: string[];
  environment: Record<string, string>;
  // Interactive execution attaches the terminal and has no deadline.
  interactive?: boolean;
  // Noninteractive input: `inherit` hands Ace's own input (a pipe or a file) to the command, with
  // its EOF; a terminal is never handed to a `-T` exec.
  stdin?: 'closed' | 'inherit';
  timeoutMs: number;
  // Put before each line of its output, for a shard's setup or teardown.
  linePrefix?: string;
  // Ends the exec early, as a cancel does: a sharded run's task deadline.
  until?: AbortSignal;
};

const interruptions = ['operation_timeout', 'operation_cancelled'];

/**
 * Tasks.Exec: runs a command inside the running container of a service.
 *
 * @returns Nothing.
 * @error `service_unknown`: given a workspace, its Compose model has no such service.
 * @error `target_not_running`: no container of the Compose project runs the service.
 * @error `task_failed`: the command exited with an error; its exit code goes in the field
 *   `childExitCode`.
 * @error `operation_timeout`, `operation_cancelled`: the exec was ended; the field `limitations`
 *   says that what it started inside the container was not.
 * @error Given a workspace, what Compose refuses while preparing it passes through.
 */
export function createExec({
  compose,
  inspection,
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  trace: Trace;
}) {
  return operation({
    name: 'Tasks.Exec',
    trace,
    validate,

    async process(input: ExecInput, { invocation }): Promise<void> {
      const environment = environmentArguments(input.environment);

      const result = await attempt(null, () =>
        compose.command(
          input.interactive
            ? {
                invocation,
                argv: ['exec', ...environment, input.service, ...input.argv],
                stdin: 'inherit',
                output: 'inherit',
                timeoutMs: null,
              }
            : {
                invocation,
                argv: ['exec', '-T', ...environment, input.service, ...input.argv],
                stream: true,
                stdin: input.stdin ?? 'closed',
                timeoutMs: input.timeoutMs,
                linePrefix: input.linePrefix,
                until: input.until,
              },
        ),
      );

      // design.md §18.1: Ace stops its own exec client but cannot safely terminate what that
      // process started inside a shared service container, so it never kills the service.
      const interrupted =
        !result.success && result.errors.some((error) => interruptions.includes(error));

      const outcome = unwrap(
        result,
        interrupted ? { limitations: ['exec_descendants_not_terminated'] } : {},
      );

      if (!processSucceeded(outcome)) {
        throw new Rejection(['task_failed'], {
          fields: { childExitCode: outcome.exitCode },
          details: { stderr: '', exitCode: outcome.exitCode, truncated: false },
        });
      }
    },
  });

  // The target is running when a container of the derived Compose project runs the service.
  async function validate(input: ExecInput): Promise<{ invocation: Invocation }> {
    const { service } = input;
    const { invocation, composeProject } = await prepared(input);

    const listed = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );

    const running = listed.some(
      (container) =>
        (container.Config?.Labels ?? container.Labels ?? {})['com.docker.compose.service'] ===
          service && container.State?.Status === 'running',
    );

    if (!running) {
      reject('target_not_running');
    }

    return { invocation };
  }

  async function prepared(
    input: ExecInput,
  ): Promise<{ invocation: Invocation; composeProject: string }> {
    if ('invocation' in input) {
      return input;
    }

    const { context, service } = input;
    const { model, ...invocation } = await compose.prepare({ context });

    if (!model.services[service]) {
      return reject('service_unknown');
    }

    return { invocation, composeProject: context.composeProject };
  }
}
