import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { ComposeInvocation, Compose } from '@/infrastructure/compose.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { owns, type OwnershipLabels } from '@/stacks/ownership.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type ExecInput = {
  invocation: Omit<ComposeInvocation, 'model'>;
  workspace: Workspace;
  ownership: OwnershipLabels;
  service: string;
  argv: string[];
  environment: Record<string, string>;
  // Interactive execution attaches the terminal and has no deadline.
  interactive?: boolean;
  timeoutMs: number;
};

const interruptions = ['operation_timeout', 'operation_cancelled'];

function inspectedLabels(inspection: Inspection): Record<string, string> {
  return inspection.Config?.Labels ?? inspection.Labels ?? {};
}

function validate({ environment }: ExecInput): string[] {
  // A task-only override file cannot reach an existing container, and `exec -e` would put the
  // values in argv, so exec tasks cannot carry task environment in v1.
  return Object.keys(environment).length ? ['exec_environment_unsupported'] : [];
}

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

  async function targetRunning({
    workspace,
    ownership,
    service,
  }: ExecInput): Promise<OperationResult<boolean>> {
    const listed = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${workspace.composeProject}`,
    );

    if (!listed.success) {
      return listed;
    }

    const running = listed.data.some((container) => {
      const labels = inspectedLabels(container);

      return (
        labels['com.docker.compose.service'] === service &&
        owns(labels, ownership) &&
        container.State?.Status === 'running'
      );
    });

    return succeed(running);
  }

  return operation<ExecInput, void>('Tasks.Exec', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const running = await targetRunning(input);

    if (!running.success) {
      return running;
    }

    if (!running.data) {
      return fail('target_not_running');
    }

    const result = await compose.command(
      input.interactive
        ? {
            invocation: input.invocation,
            argv: ['exec', input.service, ...input.argv],
            stdin: 'inherit',
            output: 'inherit',
            timeoutMs: null,
          }
        : {
            invocation: input.invocation,
            argv: ['exec', '-T', input.service, ...input.argv],
            stream: true,
            timeoutMs: input.timeoutMs,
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

      return fail('task_failed');
    }

    return succeed(undefined);
  });
}
