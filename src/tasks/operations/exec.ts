import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import { environmentArguments } from '@/tasks/lib/environment.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { type ComposeInvocation } from '@/infrastructure/compose.ts';

type ExecInput = {
  invocation: Omit<ComposeInvocation, 'model'>;
  composeProject: string;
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

export function createExec({
  compose,
  inspection,
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  trace: Trace;
}) {
  const { report } = trace;

  // The target is running when a container of the derived Compose project runs the service.
  async function targetRunning({
    composeProject,
    service,
  }: ExecInput): Promise<OperationResult<boolean>> {
    const listed = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );

    if (!listed.success) {
      return listed;
    }

    return succeed(
      listed.data.some(
        (container) =>
          (container.Config?.Labels ?? container.Labels ?? {})['com.docker.compose.service'] ===
            service && container.State?.Status === 'running',
      ),
    );
  }

  return operation<ExecInput, void>('Tasks.Exec', trace, async (input) => {
    const running = await targetRunning(input);

    if (!running.success) {
      return running;
    }

    if (!running.data) {
      return fail('target_not_running');
    }

    const environment = environmentArguments(input.environment);

    const result = await compose.command(
      input.interactive
        ? {
            invocation: input.invocation,
            argv: ['exec', ...environment, input.service, ...input.argv],
            stdin: 'inherit',
            output: 'inherit',
            timeoutMs: null,
          }
        : {
            invocation: input.invocation,
            argv: ['exec', '-T', ...environment, input.service, ...input.argv],
            stream: true,
            stdin: input.stdin ?? 'closed',
            timeoutMs: input.timeoutMs,
            linePrefix: input.linePrefix,
            until: input.until,
          },
    );

    if (!result.success) {
      // design.md §18.1: Ace stops its own exec client but cannot safely terminate what that
      // process started inside a shared service container, so it never kills the service.
      if (result.errors.some((error) => interruptions.includes(error))) {
        report.limitations = ['exec_descendants_not_terminated'];
      }

      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return failWithDetails('task_failed', { stderr: '', exitCode: result.data.exitCode });
    }

    return succeed(undefined);
  });
}
