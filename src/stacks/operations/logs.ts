import { fail, failWithDetails, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type LogsInput = {
  project: Project;
  workspace: Workspace | null;
  service: string | null;
  follow: boolean;
  tail: number;
};

type LogsOutput = { service: string | null; follow: boolean; tail: number; truncated: boolean };

const finiteTimeoutMs = 120000;

// Following ends on the AbortSignal; this is the largest delay setTimeout accepts.
const followTimeoutMs = 2 ** 31 - 1;

function validate({ workspace, tail }: LogsInput): string[] {
  const errors: string[] = [];

  if (!workspace) {
    errors.push('workspace_not_found');
  }

  if (!Number.isInteger(tail) || tail < 0) {
    errors.push('arguments_invalid');
  }

  return errors;
}

export function createLogs({
  state,
  compose,
  trace,
}: {
  state: State;
  compose: Compose;
  trace: Trace;
}) {
  const { report } = trace;

  return operation<LogsInput, LogsOutput>('Stacks.Logs', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const { project, service, follow, tail } = input;
    const workspace = input.workspace as Workspace;
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    // Logs are read-only: no generated overlay is written for them.
    const prepared = await compose.prepare({
      project,
      workspace,
      reservations: registry.data.reservations.filter(
        (reservation) => reservation.workspaceId === workspace.id,
      ),
      overlay: false,
    });

    if (!prepared.success) {
      return prepared;
    }

    if (service && !prepared.data.model.services[service]) {
      return fail('service_unknown');
    }

    const argv = [
      'logs',
      ...(follow ? ['--follow'] : []),
      '--tail',
      String(tail),
      ...(service ? [service] : []),
    ];

    const result = await compose.command({
      invocation: prepared.data,
      argv,
      stream: true,
      timeoutMs: follow ? followTimeoutMs : finiteTimeoutMs,
    });

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return failWithDetails('compose_failed', result.data);
    }

    return succeed({ service, follow, tail, truncated: result.data.truncated });
  });
}
