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
  base_ref_unresolved:
    'The repository base ref could not be resolved. Check the remote and branch.',
  branch_in_use: 'This workspace name is already in use by another active workspace.',
  branch_invalid: 'The repository or branch name is invalid.',
  command_unavailable: 'This command has not been implemented yet.',
  project_required: 'Run inside a registered project or one of its workspaces.',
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
  definition_changed: 'The project definition changed since it was planned. Rerun the command.',
  definition_path_invalid: 'The project manifest path does not exist or is inaccessible.',
  volume_missing: 'A recorded persistent volume is missing. Ace will not recreate it empty.',
  foreign_resource_conflict:
    'A Docker object with a planned name is not owned by this workspace. Remove or rename it.',
  resource_ownership_unknown: 'Ace cannot prove it owns this resource, so it left it untouched.',
  container_missing: 'An expected service container was not created. Check stack logs.',
  readiness_timeout: 'A service did not become ready in time. Check stack status and logs.',
  readiness_unhealthy: 'A service healthcheck reported unhealthy. Check stack logs.',
  endpoint_unavailable: 'The endpoint has no reserved port in this workspace.',
  docker_inspect_failed: 'Docker could not inspect a resource. Check the local Docker engine.',
  docker_output_invalid: 'Docker returned output Ace could not read. Check the Docker version.',
  compose_output_invalid: 'Compose returned a model Ace could not read. Check Compose version.',
  compose_feature_unsupported: 'The Compose definition uses a feature Ace does not isolate.',
  build_image_not_isolated: 'Built images need a workspace-namespaced tag such as ACE_NAMESPACE.',
  directory_bind_unsupported: 'A bind mount points outside the workspace source or state roots.',
  port_binding_invalid: 'Publish managed ports only through their generated port variables.',
  resource_scope_invalid: 'A volume or network scope conflicts with its Compose declaration.',
  port_conflict: 'The allocated port is already in use by another workspace or process.',
  cleanup_incomplete: 'Cleanup did not finish. Inspect the reported resources before retrying.',
  operation_cancelled: 'The operation was cancelled.',
  operation_timeout: 'The operation timed out.',
  task_failed: 'The task exited unsuccessfully. See the child exit code and output above.',
  task_arguments_not_allowed: 'This task does not accept arguments after --.',
  target_not_running: 'The target service is not running. Start it with ace stack up.',
  exec_environment_unsupported: 'Exec tasks cannot carry task environment; use run mode.',
  override_cleanup_failed: 'A temporary environment override could not be removed.',
  override_write_failed: 'The temporary environment override could not be written.',
  environment_mismatch: 'Compose did not resolve the task environment as written.',
  environment_file_missing: 'A declared task environment file does not exist.',
  environment_invalid: 'A task environment value is invalid.',
  dotenv_malformed: 'A task environment file has a malformed assignment.',
  data_deletion_not_authorized: 'This destructive task needs explicit data-deletion authorization.',
  confirmation_required:
    'Confirm interactively, or pass --yes to workspace remove; destructive tasks in default do not accept --yes.',
  interactive_json_not_allowed:
    'Interactive execution cannot share output with a JSON channel; drop --json.',
  test_resource_unsafe: 'Test-data tasks may only write volumes declared with purpose: test.',
  external_resource_mutation: 'A data-changing task may not write an external resource.',
  volume_unknown: 'A task names a volume that is not declared in resources.volumes.',
  affected_volumes_incomplete: 'affectedVolumes must list every persistent mount of the task.',
  startup_task_unsafe: 'Startup tasks must declare effect: idempotent-bootstrap.',
  startup_service_invalid: 'Default services must be long-running; remove one-shot services.',
  opener_failed: 'The browser opener exited with an error. Use ace open --print to get the URL.',
  unsupported_platform: 'Opening a browser is supported on macOS and Linux. Use ace open --print.',
  endpoint_unknown: 'The requested endpoint is not declared. Check endpoints in the manifest.',
  endpoint_invalid: 'An endpoint or binding references an undeclared endpoint or a non-TCP port.',
  port_invalid: 'Each managed port needs its own unique variable name.',
  build_owner_invalid: 'A buildOwner must declare a build and share its image with its consumers.',
  process_unavailable: 'A required executable could not be started. Check that it is installed.',
  environment_reserved: 'ACE_* variables are reserved for Ace; rename the variable.',
  task_repository_ambiguous: 'Set repository on this task; its service maps to several.',
  task_repository_invalid: 'The task repository is not declared in the manifest.',
  task_environment_path_invalid: 'A task environment file path escapes its repository.',
  git_failed:
    'A Git operation failed. Check that the remote is reachable and credentials are valid.',
  repository_path_invalid: 'The repository path does not exist in the workspace source.',
  repository_unknown: 'A referenced repository is not declared in the manifest.',
  source_path_invalid: 'The source path does not exist within the workspace.',
  source_missing: 'A required source checkout is missing from the workspace.',
  remote_workspace_unsupported:
    'Remote Docker contexts are not supported for source-mounted workspaces.',
  workspace_exists: 'A workspace with this name already exists in the selected installation.',
  workspace_failed:
    'The workspace is in a failed state. Remove and recreate it, or inspect its journal.',
  workspace_mode_unsupported: 'The requested workspace mode is not supported by this installation.',
  workspace_default_protected:
    'The default workspace is the primary checkout; ace workspace remove never deletes it.',
  workspace_is_default: 'This action does not apply to the default workspace. Name another one.',
  workspace_dirty:
    'The workspace source has uncommitted or untracked changes. Commit them or pass --discard-source.',
  workspace_not_stopped: 'Workspace containers did not stop, so nothing was deleted. Retry.',
  workspace_running: 'Stop the workspace with ace stack stop before refreshing it.',
  workspace_not_ready: 'The workspace is not ready. Inspect it with ace recover --workspace.',
  foreign_volumes_present:
    'Volumes not owned by this workspace use its names; Ace left them untouched. Inspect them.',
  lock_foreign_host:
    'The lock is held by another host; Ace cannot prove it is dead. Use ace recover or ace doctor.',
  skill_install_conflict:
    'A file, directory or link that is not the Ace skill already exists there. Ace left it untouched; remove or rename it, then rerun ace skill install.',
  skill_install_home_required: 'HOME is not set. Set HOME so Ace can find the skill roots.',
  skill_install_root_invalid: 'HOME and CODEX_HOME must be absolute paths.',
  skill_install_source_missing:
    'The Ace skill (skills/ace/SKILL.md) is missing from this checkout.',
  skill_install_link_failed: 'Ace could not create the skill link. See the stderr below.',
  workspace_root_invalid:
    'The workspace root path is outside the allowed state or source directories.',
};

export function exitCode(result: OperationResult<unknown>): number {
  if (result.success) {
    return 0;
  }

  const { errors } = result;

  if (errors.some((error) => ['cleanup_incomplete', 'override_cleanup_failed'].includes(error))) {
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
    ) ||
    errors.includes('data_deletion_not_authorized') ||
    errors.includes('interactive_json_not_allowed')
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
    // Some ids carry a ':kind:name' detail suffix; the prose is keyed by the bare id.
    const message =
      messages[error.split(':')[0]] ?? 'Check the project definition and selected operation.';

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
