import type { OperationResult } from '@/core/operation.ts';

export type Envelope = {
  schemaVersion: 1;
  invocationId: string;
  projectId: string | null;
  installationId: string | null;
  workspace: string | null;
  operation: string;
  result: OperationResult<unknown>;
  report: Record<string, unknown>;
};

const messages: Record<string, string> = {
  arguments_invalid: 'Check the command and options with ace help.',
  command_unavailable: 'This command has not been implemented yet.',
  project_required: 'Select a registered project with --project or run inside its directory.',
  project_not_found: 'The selected project does not exist. Run ace project list.',
  project_not_registered: 'Register this manifest with ace project register <manifest>.',
  project_ambiguous: 'Multiple installations match. Select an installation UUID.',
  workspace_not_found: 'The selected workspace does not exist.',
  manifest_invalid: 'The manifest is invalid. Check the documented schema and file paths.',
  state_invalid: 'The state registry is invalid. Preserve it for inspection; do not reset it.',
  dependency_cycle: 'Remove the dependency cycle from the project definition.',
  service_unknown: 'A referenced service is absent from the effective Compose model.',
  task_unknown: 'The requested task is not declared in the manifest.',
  permission_required: 'Grant access to the required project/state roots or trusted executable.',
  compose_failed: 'Compose could not validate or execute this definition.',
  compose_unavailable: 'Check that the selected local Docker engine and Compose are available.',
  operation_busy:
    'Another operation holds this workspace or registry lock. Retry after it finishes.',
  internal_error: 'An unexpected internal error occurred. Use the invocation ID for diagnostics.',
};

export function exitCode(result: OperationResult<unknown>): number {
  if (result.success) {
    return 0;
  }

  const { errors } = result;

  if (errors.includes('cleanup_incomplete')) {
    return 6;
  }

  if (errors.includes('operation_cancelled')) {
    return 130;
  }

  if (errors.includes('operation_timeout') || errors.includes('readiness_timeout')) {
    return 124;
  }

  if (errors.includes('task_failed')) {
    return 5;
  }

  if (errors.includes('internal_error')) {
    return 1;
  }

  if (errors.some((error) => /^(compose|docker|process)_/.test(error))) {
    return 4;
  }

  if (
    errors.some(
      (error) =>
        /invalid|unknown|cycle|arguments|required$/.test(error) && error !== 'permission_required',
    )
  ) {
    return 2;
  }

  return 3;
}

export function renderEnvelope(envelope: Envelope, json: boolean): string {
  if (json) {
    return `${JSON.stringify(envelope)}\n`;
  }

  if (envelope.result.success) {
    return `${JSON.stringify(envelope.result.data, null, 2)}\n`;
  }

  const lines = envelope.result.errors.map((error) => {
    const message = messages[error] ?? 'Check the project definition and selected operation.';

    if (
      !envelope.result.success &&
      'details' in envelope.result &&
      envelope.result.details !== undefined
    ) {
      const { stderr, exitCode: childExitCode } = envelope.result.details;

      return `${error}: ${message}\n  stderr: ${stderr}\n  exitCode: ${childExitCode}`;
    }

    return `${error}: ${message}`;
  });

  return `${lines.join('\n')}\n`;
}
