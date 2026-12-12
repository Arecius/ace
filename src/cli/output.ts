import type { OperationResult, RejectionError } from '@/core/operation.ts';
import {
  type DeployPlan,
  type OpsPlan,
  renderDeployPlan,
  renderHuman,
  renderOpsPlan,
  renderPendingDeploys,
  renderShardRun,
} from '@/cli/human.ts';
import type { ShardRun } from '@/tasks/shards.ts';
import { plainStyle, type Style } from '@/cli/style.ts';

export type Envelope = {
  schemaVersion: 2;
  invocationId: string;
  projectId: string | null;
  workspace: string | null;
  operation: string;
  result: OperationResult<unknown>;
  report: Record<string, unknown>;
};

export function shareConfirmationQuestion(endpoints: RejectionError['endpoints']): string {
  return `Publish ${endpoints} on the internet? Anyone with the URL reaches it. [y/N] `;
}

export function shareProviderProblem(variable: string, value: string): string {
  return `${variable} needs cloudflare or ngrok, not ${value}.`;
}

// What a person reads for each identifier. `{error.<parameter>}` is filled from the error's
// parameter of that name; a message under `<id>:<reason>` goes with that `reason` of the error.
const messages: Record<string, string> = {
  run_owner_invalid:
    'Ace could not verify a task owner. Inspect the runtime owner records before retrying down.',
  stack_task_cancel_timeout:
    'Task {error.task} did not end within 30 seconds of cancellation. Inspect its terminal and retry down after it ends.',
  stack_task_running:
    'Task {error.task} is still running. Stop it with Ctrl-C in the terminal running it, or use ace down --force.',
  arguments_invalid: 'Check the command and options with ace help.',
  base_ref_unresolved:
    'The repository base ref could not be resolved. Check the remote and branch.',
  branch_in_use:
    'The branch is already checked out in another worktree. Pick another workspace name or pass --branch.',
  branch_invalid: 'The repository or branch name is invalid.',
  project_required: 'Run inside a project (a folder with ace.yaml) or one of its workspaces.',
  workspace_not_found: 'The selected workspace does not exist.',
  manifest_invalid: 'The manifest is invalid. Check the documented schema and file paths.',
  dependency_cycle: 'Remove the dependency cycle from the project definition.',
  reference_unknown: 'A referenced entry is absent from the project definition.',
  service_unknown: 'A referenced service is absent from the effective Compose model.',
  task_unknown: 'The requested task is not declared in the manifest.',
  permission_required:
    'The system or the launcher refused access to a file or program. Check its permissions.',
  compose_failed: 'Compose could not validate or execute this definition.',
  internal_error: 'An unexpected internal error occurred. Use the invocation ID for diagnostics.',
  definition_path_invalid: 'The project manifest path does not exist or is inaccessible.',
  foreign_resource_conflict:
    'A Docker object with a planned name is not owned by this workspace. Remove or rename it.',
  resource_ownership_unknown: 'Ace cannot prove it owns this resource, so it left it untouched.',
  container_missing: 'An expected service container was not created. Check stack logs.',
  readiness_timeout: 'A service did not become ready in time. Check stack status and logs.',
  readiness_unhealthy: 'A service healthcheck reported unhealthy. Check stack logs.',
  endpoint_unavailable: 'The endpoint has no reserved port in this workspace.',
  docker_inspect_failed: 'Docker could not inspect a resource. Check the local Docker engine.',
  docker_output_invalid: 'Docker returned output Ace could not read. Check the Docker version.',
  docker_info_failed: 'Docker could not report its CPUs and memory. Check the local Docker engine.',
  compose_output_invalid: 'Compose returned a model Ace could not read. Check Compose version.',
  compose_feature_unsupported: 'The Compose definition uses a feature Ace does not isolate.',
  build_image_not_isolated:
    "A built image's tag must start with the workspace namespace: ACE_NAMESPACE, or {namespace} in a project variable.",
  directory_bind_unsupported: 'A bind mount needs a repository to hold its source.',
  port_binding_invalid:
    'Publish each declared port on its reserved host port, through its port variable or {port.<key>} in a project variable.',
  resource_scope_invalid: 'A volume or network scope conflicts with its Compose declaration.',
  port_conflict: 'The allocated port is already in use by another workspace or process.',
  cleanup_incomplete: 'Cleanup did not finish. Inspect the reported resources before retrying.',
  operation_cancelled: 'The operation was cancelled.',
  operation_timeout: 'The operation timed out.',
  task_failed: 'The task exited unsuccessfully. See the child exit code and output above.',
  task_arguments_not_allowed: 'This task does not accept arguments after --.',
  target_not_running: 'The target service is not running. Start it with ace up.',
  environment_file_missing: 'A declared task environment file does not exist.',
  environment_file_unreadable: 'A declared task environment file cannot be read as a file.',
  deploy_environment_unknown:
    'The environment is not declared under deploy in ace.yaml. Add it or pick a declared one.',
  deploy_command_invalid:
    'A deploy needs exactly one of argv or script; a script is a relative path without ..',
  deploy_environment_path_invalid: 'A deploy environment file path escapes its folder.',
  deploy_repository_missing:
    'The deploy repository is not a Git checkout of its own. Clone it there, or set repository on the environment.',
  deploy_folder_missing:
    '{error.folder} does not exist at that commit, so the deploy has no folder to run from. Deploy a commit that has it.',
  deploy_tree_dirty:
    'The working tree has changes. Commit, stash or ignore them, then deploy again.',
  deploy_fetch_failed:
    'Ace could not fetch origin or read its tags, so it cannot tell what is published. Fix the remote and deploy again.',
  deploy_ref_invalid: 'That is not a tag, a branch or a commit, and Ace will not pass it to Git.',
  deploy_ref_ambiguous:
    'That name is both a tag and a branch. Say which one: refs/tags/<name> or origin/<name>.',
  deploy_ref_unresolved:
    'No tag, branch or commit has that name. Check the name, or push it and deploy again.',
  deploy_branch_differs:
    'The local branch differs from origin. Push or pull so both match, or deploy origin/<branch> to mean what origin has.',
  deploy_commit_unpublished:
    'The commit is on no branch or tag of origin. Push it, then deploy again.',
  deploy_tag_differs:
    'Origin has that tag at a different commit. Update yours with git fetch origin tag <name> --force, or deploy another ref.',
  deploy_script_missing:
    '{error.script} does not exist at that commit. Deploy a commit that has it, or fix the path in ace.yaml.',
  deploy_script_not_executable:
    '{error.script} is not executable at that commit. Run git update-index --chmod=+x on it and commit.',
  deploy_environment_file_missing:
    '{error.file} does not exist in the checkout. Create it, then deploy again.',
  deploy_environment_file_malformed:
    '{error.file} has a malformed assignment. Use KEY=value lines. The line is not shown; it may hold a secret.',
  deploy_environment_file_unreadable:
    '{error.file} cannot be read. Make it a readable file, then deploy again.',
  deploy_environment_value_refused:
    '{error.variable} holds a NUL character, which no program can receive. Remove it from the environment file. The value is not shown.',
  deploy_environment_refused:
    '{error.variable} cannot reach a deploy script: Ace may not start a program with a variable that changes how programs load. Unset it or remove it from the environment file.',
  deploy_temp_unavailable:
    'Ace could not make its temporary folder. Point TMPDIR at a writable folder with room for a checkout.',
  deploy_temp_not_executable:
    '{error.folder} does not allow running programs, so the script could not start. Point TMPDIR at a folder that does.',
  deploy_worktree_failed:
    "Git could not create the temporary worktree. If the temporary folder is full, point TMPDIR at one with room. Git's own message is below.",
  deploy_failed: 'The deploy script exited unsuccessfully. See the exit code and output above.',
  deploy_tag_push_failed:
    'The deploy ran, but Ace could not push its tag to origin, so ace deploys may not show it. To push it by hand:',
  deploy_tag_failed:
    'The deploy ran, but Ace could not make its tag in this checkout (tags: local), so ace deploys will not show it.',
  deploy_history_unreachable:
    'Ace could not read the deploy tags from origin, and it keeps no other copy. Fix the remote and try again.',
  deploy_status_invalid: 'A deploy status script is a relative path without ..',
  ops_command_invalid:
    'An ops task needs exactly one of argv or script; a script is a relative path without ..',
  ops_summary_invalid:
    'A summary goes on an argv task and is one line. A script says its summary in its header.',
  ops_environment_unknown:
    'The environment is not declared under deploy in ace.yaml. Run ace ops to see the declared ones.',
  ops_task_unknown:
    'The task is not declared under ops for that environment. Run ace ops <environment> to see them.',
  ops_script_missing:
    '{error.script} does not exist in the checkout. Create it, or fix the path in ace.yaml.',
  ops_script_not_executable: '{error.script} is not executable. Run chmod u+rx on it.',
  'ops_script_not_executable:not_regular':
    '{error.script} is not a regular file. Put the script there, or fix the path in ace.yaml.',
  ops_environment_file_missing:
    '{error.file} does not exist in the checkout. Create it, then run it again.',
  ops_environment_file_malformed:
    '{error.file} has a malformed assignment. Use KEY=value lines. The line is not shown; it may hold a secret.',
  ops_environment_file_unreadable:
    '{error.file} cannot be read. Make it a readable file, then run it again.',
  ops_environment_value_refused:
    '{error.variable} holds a NUL character, which no program can receive. Remove it from the environment file. The value is not shown.',
  ops_environment_refused:
    '{error.variable} cannot reach an ops script: Ace may not start a program with a variable that changes how programs load. Unset it or remove it from the environment file.',
  ops_confirmation_required:
    'This task changes things and asks you to confirm, and there is no terminal to ask on. Pass --yes to confirm it.',
  ops_temp_folder_unusable:
    '{error.folder} cannot hold a temporary file, and a task on a terminal needs one. Create the folder, make it writable, or point TMPDIR at one that is.',
  ops_declined: 'Nothing ran.',
  ops_failed: 'The ops script exited unsuccessfully. See the exit code and output above.',
  dotenv_malformed: 'A task environment file has a malformed assignment.',
  data_deletion_not_authorized:
    'The workspace has data volumes. Pass --delete-data to delete them with the workspace.',
  confirmation_required:
    'ace workspace remove and ace workspace prune ask you to confirm, and there is no terminal to ask on. Pass -f to confirm (workspace remove also takes --yes).',
  confirmation_declined: 'You answered no, so nothing was removed.',
  interactive_json_not_allowed:
    'Interactive execution cannot share output with a JSON channel; drop --json.',
  volume_unknown: 'A declared volume is absent from the effective Compose model.',
  startup_service_invalid: 'Default services must be long-running; remove one-shot services.',
  opener_failed: 'The browser opener exited with an error. Use ace open --print to get the URL.',
  unsupported_platform: 'Opening a browser is supported on macOS and Linux. Use ace open --print.',
  endpoint_unknown: 'The requested endpoint is not declared. Check endpoints in the manifest.',
  endpoint_invalid:
    'An endpoint is invalid: its port must be a tcp port of its service, its key must match ^[a-z][a-z0-9_-]*$ and give its own ACE_URL_ variable, its domain (if set) must produce a unique valid hostname compatible with tls/scheme, and defaults.endpoint must name a declared endpoint.',
  port_invalid:
    'Each port needs its own variable, and no two ports may publish the same service, target and protocol.',
  build_owner_invalid: 'A buildOwner must declare a build and share its image with its consumers.',
  process_unavailable: 'A required executable could not be started. Check that it is installed.',
  environment_reserved: 'ACE_* variables are reserved for Ace; rename the variable.',
  variable_name_reserved:
    'ACE_* names are reserved for Ace: name project variables and port variables otherwise (ACE_PORT_* stays allowed for ports).',
  variable_invalid: 'A project variable has the same name as a port variable; keep one.',
  variable_placeholder_unknown:
    'A project variable uses an unknown placeholder. Known: {namespace}, {workspace}, {project}, {port.<port key>}, {url.<endpoint key>}, {host.<endpoint key>}.',
  task_repository_ambiguous: 'Set repository on this task; its service maps to several.',
  task_repository_invalid: 'The task repository is not declared in the manifest.',
  task_environment_path_invalid: 'A task environment file path escapes its repository.',
  git_too_old:
    'Git {error.installed} is older than {error.minimum}, the oldest Ace works with. Update Git: until then workspaces, ace init in a repository and deploys are refused.',
  git_version_unreadable:
    'Ace could not read the version of Git. It needs {error.minimum} or later.',
  git_failed:
    'A Git operation failed. Check that the remote is reachable and credentials are valid.',
  repository_path_invalid: 'The repository path does not exist in the workspace source.',
  repository_unknown: 'A referenced repository is not declared in the manifest.',
  source_path_invalid: 'The source path does not exist within the workspace.',
  source_missing: 'A required source checkout is missing from the workspace.',
  setup_file_failed:
    'The system refused a file Ace needed for the setup (a full disk, a folder where a file is expected). Check the space and the paths.',
  workspace_mode_unsupported:
    'workspaces.mode directory cannot be used together with repositories.',
  workspace_git_required:
    'A named workspace is a Git worktree and this project is in no Git repository. Run git init and commit your files, or set workspaces.mode: directory in ace.yaml for a stack that runs only images.',
  workspace_commit_required:
    'A named workspace is a Git worktree and holds only what is committed. Commit the Compose files listed below first, or set workspaces.mode: directory in ace.yaml.',
  compose_directory_outside_repository:
    "compose.projectDirectory leads outside the repository, so a workspace's worktree cannot hold it. Keep it inside the repository, or use workspaces.mode: directory.",
  project_id_shared:
    '{error.folder} of this repository is also project {error.project}. Give one of them another id in its ace.yaml.',
  workspace_project_folder_missing:
    "Branch {error.branch} has no {error.folder}, where this project's ace.yaml is. Commit the project to that branch, or pick another branch with --branch.",
  'workspace_project_folder_missing:detached':
    "The worktree at {error.worktree} is on no branch (commit {error.commit}) and has no {error.folder}, where this project's ace.yaml is. Check out a branch that has the project in that worktree, or pick another workspace name.",
  manifest_exists:
    'This folder already has an ace.yaml, and ace init never overwrites it. Edit it, or remove it and run ace init again.',
  compose_file_not_found:
    'No Compose file here: ace init reads compose.yaml, compose.yml, docker-compose.yaml or docker-compose.yml in the current folder.',
  compose_file_invalid:
    'A Compose file is not a YAML mapping, or its services is not one. Check it with docker compose config.',
  compose_services_missing:
    'The Compose files declare no service ace up would start: there is none, or each has a profile. Add one, or write ace.yaml by hand and list the profile in compose.profiles.',
  seed_volume_unknown:
    '--seed names {error.volume}, which is not under volumes in the Compose files. Name one that is, or use all or none.',
  workspace_default_protected:
    "default is the project's own checkout: it cannot be created or removed as a named workspace.",
  compose_command_failed: 'docker compose ended with an error; its own output is above.',
  volume_move_confirmation_required:
    '--move deletes the old volumes after copying them, and there is no terminal to ask on. Pass -f to confirm it.',
  volume_move_declined: 'You answered no, so no volume was copied or deleted.',
  volume_source_invalid:
    '--from must name another Compose project (the old stack, for example the folder name it ran from), not this workspace.',
  volume_key_unknown: '--map names a volume key the Compose file does not declare.',
  volume_source_missing: 'No volume of the --from project matches a volume of this workspace.',
  volume_copy_image_missing:
    'The service image that mounts the volume is not on this machine. Pull or build it first (ace compose pull, ace compose build), without starting the stack.',
  volume_in_use:
    'A container uses a source or target volume. Stop both stacks (ace down, and docker compose down for the old one), then retry.',
  volume_not_empty:
    "The workspace's volume already holds data that is not a copy of the old volume; Ace never overwrites it. Remove it with ace down --volumes if that data can go, then retry.",
  disk_space_insufficient:
    'Docker lacks free disk for the copy (needed and free sizes are in the plan). Free space, or use --move so only the largest volume is copied at once.',
  volume_copy_tool_missing:
    'The service image lacks sh, cp, find, stat or sha256sum, which the copy needs.',
  volume_copy_failed: 'Copying the volume failed; Docker said why below. The source is untouched.',
  volume_copy_mismatch:
    'The copy did not match its source, so Ace deleted the copy. The source is untouched.',
  volume_copy_invalid: 'The copy was asked with a missing or identical source and target.',
  volume_seed_invalid:
    "A volume with `seed` must be the workspace's own (scope: workspace), and seed names a workspace.",
  volume_seed_confirmation_required:
    "Seeding needs a full copy, which stops the source workspace's service until it is done. Run it on a terminal to confirm, or pass -f.",
  volume_seed_declined:
    'You answered no, so the volumes were not copied and the stack was not started.',
  volume_reflink_unavailable:
    "A reflink clone does not work here: Docker's filesystem has no reflinks, or the image's cp lacks --reflink. Leave out --seed-strategy reflink.",
  volume_overlay_unavailable:
    'Docker here cannot mount an overlay volume (rootless or remote Docker?). Leave out --seed-strategy overlay.',
  volume_seed_source_stop_failed:
    "Ace could not stop the source workspace's service to read its volume.",
  volume_seed_source_restart_failed:
    "The volume was seeded, but Ace could not start the source workspace's service again: run ace up in that workspace.",
  variant_unknown: 'That variant is not in ace.yaml: name one under variants.',
  variant_mismatch:
    'The stack runs variant {error.running}, not {error.asked}. Change it with ace up --variant (or --set), or ace down first; without --variant or --set, commands use the running one.',
  stack_already_running:
    'Workspace {error.workspace} is already running (services: {error.services}), so nothing was started and no setup or startup task ran. Use ace status to see it, ace restart to restart it or ace open to open it.',
  stack_start_conflict:
    "Another command was starting the same stack at the same time and Docker refused a name the other command had just taken. Docker's own message is below. Run the command again.",
  workspace_dirty:
    'The workspace holds uncommitted, unpublished or unrelated files (listed below). Save them or pass --discard-source.',
  skill_install_conflict:
    'A file, directory or link that is not the Ace skill already exists there. Ace left it untouched; remove or rename it, then rerun ace skill install.',
  skill_install_root_unusable:
    'The skills folder is not a usable folder: it is a file, or a link to a folder that no longer exists. Ace left it untouched; fix or remove it, then rerun ace skill install.',
  skill_install_home_required: 'HOME is not set. Set HOME so Ace can find the skill roots.',
  skill_install_root_invalid: 'HOME and CODEX_HOME must be absolute paths.',
  skill_install_source_missing:
    'The Ace skill (skills/ace) is missing from this Ace build or checkout.',
  directory_required: 'A directory is needed to resolve the workspace.',
  workspace_marker_invalid:
    'The .ace/workspace.json marker is unreadable or malformed. Fix or remove it.',
  workspace_link_broken:
    'Git does not link this workspace folder to a checkout of the project, as after the main checkout moved. Run the command in the main checkout with -w and the workspace name.',
  workspace_project_mismatch:
    'The workspace belongs to a different project than its manifest names.',
  workspace_resolution_failed: 'Ace could not resolve the workspace for this directory.',
  project_name_invalid: 'The project name is empty or cannot be used in a Compose project name.',
  workspace_name_invalid:
    'The workspace name is empty or cannot be used in a Compose project name.',
  stack_project_invalid: 'The Compose project name is empty or contains unsupported characters.',
  ports_required: 'The manifest declares no managed ports to resolve.',
  task_command_invalid:
    'A task needs exactly one of argv or script; a script is a relative path without .. that goes with no targetedArgv.',
  task_host_files_invalid:
    'hostFiles needs a task that takes arguments (forwardArgs: append) and runs once in a container of its own: not mode exec, not parallel.',
  host_file_path_invalid:
    'A file given to the task has a colon in its path, which a mount cannot name. Rename or move it.',
  task_parallel_invalid:
    'A task that runs in shards (parallel) needs mode run and cannot be interactive, nor can its shard setup or teardown.',
  task_shard_failed:
    "A dependsOn task, a shard, its setup or its teardown failed. See the lines above and the shard's output.",
  task_limits_unwritable:
    'Ace could not write the task container limits in the temporary folder. Check TMPDIR and its permissions.',
  shard_limits_unwritable:
    'Ace could not write the shard limits file in the temporary folder. Point TMPDIR at a writable folder.',
  task_shards_invalid: '--shards goes with a task that declares parallel in ace.yaml.',
  workspace_creation_failed:
    'The workspace folder could not be created. Re-run the command; it continues where it stopped.',
  permission_denied: 'A tool was refused access by the system. Its own message is below.',
  workspace_path_exists:
    'The workspace folder already exists and holds files Ace did not put there (listed below). Move them or choose another name.',
  workspace_root_invalid: 'The workspace folder is the project itself or contains it.',
  workspace_owned_elsewhere:
    'The workspace folder belongs to another repository, checkout or project. Choose another name.',
  workspaces_folder_shared:
    'Another checkout of this project ({error.checkout}) uses the workspaces folder {error.folder}. Give this checkout its own with git config ace.workspacesRoot {error.suggested}, or, where it is in no Git repository, with workspaces.root in its ace.yaml. Remove any workspace this checkout has in the old folder first.',
  definition_missing: 'A Compose file of the definition is missing from the workspace.',
  docker_remove_failed:
    'Docker could not remove an object of the workspace. Its own message is below.',
  image_list_failed: 'Docker could not list the images. Its own message is below.',
  image_tag_failed: 'Docker could not tag a built image. Its own message is below.',
  image_remove_failed: 'Docker could not remove an image. Its own message is below.',
  slot_pool_unusable:
    'Ace could not use its slot folder. Make it a folder only you can open, or point ACE_SLOTS_DIR at one.',
  'slot_pool_unusable:path_too_long':
    'The slot folder path is too long for the sockets Ace keeps in it. Point ACE_SLOTS_DIR at a shorter folder only you can open.',
  slot_request_exceeds_capacity:
    "The task asks for more cpus or memory than the machine's pool has (three quarters of Docker's cpus, or ACE_HOST_CPUS). Lower cpus or memory in ace.yaml, or raise ACE_HOST_CPUS.",
  slot_request_invalid: 'Task cpus must be above zero and memory cannot be negative.',
  slot_wait_cancelled:
    'The run was cancelled while it waited for other runs to free cpus or memory.',
  host_cpus_invalid: 'ACE_HOST_CPUS must be a number of cpus above zero.',
  task_cost_invalid:
    "A task's cpus and memory go on a task without parallel (a parallel block declares its shards' own), and memory needs cpus.",
  share_token_missing:
    'Sharing through {error.provider} needs an account token: set {error.variable} in your environment and run it again. Cloudflare needs none (--provider cloudflare).',
  share_confirmation_required:
    'ace share publishes {error.endpoints} to anyone with the URL and asks you to confirm, and there is no terminal to ask on. Pass --yes to confirm it.',
  share_declined: 'You answered no, so nothing was shared.',
  share_hostname_invalid:
    '{error.hostname} is not a hostname a share can have: lower-case letters, digits and hyphens, with its domain.',
  share_hostname_one_endpoint:
    'One hostname goes with one endpoint: share one at a time, or set ACE_SHARE_DOMAIN for a hostname each.',
  share_cloudflared_missing:
    'A Cloudflare share with its own hostname uses your account through cloudflared, which is not installed. Install it and run cloudflared tunnel login, or drop the hostname for a quick tunnel.',
  share_cloudflare_login_missing:
    'cloudflared is not logged in to a Cloudflare account. Run cloudflared tunnel login and choose the domain, then run ace share again.',
  share_tunnel_failed:
    'cloudflared could not set up the tunnel of your account for {error.endpoint}. Its own message is below.',
  share_service_not_running:
    'The service {error.service} is not running, so there is nothing to share. Start the stack with ace up first.',
  share_network_internal:
    'Every network of {error.service} is internal, so a tunnel on it cannot reach the internet. Put the service on a network that is not internal.',
  share_auth_invalid:
    'ACE_SHARE_AUTH needs user:password: a user of letters, digits and ._@- and a password on one line.',
  share_start_failed:
    'The tunnel for {error.endpoint} could not be started. What the tool said is below.',
  share_url_timeout:
    'The tunnel for {error.endpoint} gave no public URL in time. Check the network and run ace share again.',
  share_stop_failed: 'Docker could not remove a tunnel container. Its own message is below.',
  debug_invalid:
    'A debug entry of ace.yaml needs terminal: true or a port, its port must be a declared TCP port and its variant a declared variant.',
  debug_service_unknown:
    'ace.yaml declares no debugger for {error.service}: add it under debug, with terminal: true or a port. ace debug lists the ones declared.',
  debug_service_not_running:
    'The service {error.service} is not running, so there is nothing to debug. Start the stack with ace up first.',
  debug_variant_inactive:
    'Debugging {error.service} needs the variant {error.variant}, and the stack runs {error.running}. Start it with ace up --variant {error.variant}.',
  debug_terminal_undeclared:
    'The debugger of {error.service} declares no terminal, so there is nothing to attach to. Run ace debug {error.service} without --index for its address.',
  debug_terminal_missing:
    'The service {error.service} has no terminal: give it stdin_open: true and tty: true in its Compose file, then ace up.',
  debug_index_unknown:
    'No running container of {error.service} has the number {error.index}. ace status shows the ones that run.',
  proxy_host_conflict:
    'Hostname {error.host} is claimed by multiple running stacks ({error.stacks}). Stop one or give each endpoint a distinct host.',
  proxy_network_failed: 'Docker could not connect the shared Ace proxy to a stack network.',
  proxy_dir_untrusted:
    "The folder for the proxy's files is a symlink, belongs to another user or is not a folder. Remove it, or point ACE_PROXY_DIR at a folder only you own.",
  proxy_config_invalid: 'Caddy rejected the generated proxy configuration.',
  proxy_port_conflict:
    'Ports 80 or 443 on 127.0.0.1 are already in use by another process. Stop the conflicting service or set domain: { proxy: false }, then run ace proxy up once the ports are free.',
  proxy_start_failed: 'Docker could not start the shared Ace proxy container.',
  proxy_reload_failed: 'Caddy could not reload the updated proxy configuration.',
  proxy_stop_failed: 'Docker could not stop or remove the shared Ace proxy container or volume.',
  proxy_ca_missing:
    'The local proxy root CA does not exist yet. Start a stack with a domain endpoint (ace up) first.',
  proxy_ca_invalid: 'The exported proxy root CA is not a valid public PEM certificate.',
  proxy_trust_failed:
    'Installing the proxy root CA in the system trust store failed. Use ace proxy trust --print to inspect the certificate and command.',
};

// Writes Ace's output to a standard stream. A reader can go away at any moment, as a closed pipe or
// a closed terminal: what is lost then is the rest of the output, never the work still to finish.
type OutputStream = { writeSync(bytes: Uint8Array): number };

function writeOutput(stream: OutputStream, state: { open: boolean }, output: string): void {
  try {
    if (state.open) {
      stream.writeSync(new TextEncoder().encode(output));
    }
  } catch {
    Object.assign(state, { open: false });
  }
}

export function outputTo(stream: OutputStream): (output: string) => void {
  const state = { open: true };

  return (output) => writeOutput(stream, state, output);
}

// The exit code of each error identifier; one that is not listed ends with 3, a refusal of the
// state things are in. With several errors, the first code of `exitPrecedence` that any of them has
// wins. `compose_command_failed` is apart: `ace compose` ends as Compose did.
const exitCodes: Record<number, string[]> = {
  // What Ace started could not all be cleaned up.
  6: ['cleanup_incomplete'],
  // Cancelled, as a shell reports Ctrl-C.
  130: ['operation_cancelled'],
  // Out of time, as `timeout` reports it.
  124: ['operation_timeout', 'readiness_timeout'],
  // The project's own task or script failed.
  5: ['deploy_failed', 'ops_failed', 'task_failed', 'task_shard_failed'],
  // The deploy ran and its tag could not be written or published.
  7: ['deploy_tag_failed', 'deploy_tag_push_failed'],
  // A defect in Ace.
  1: ['internal_error'],
  // Docker or Compose refused or could not be run, or Git is too old for Ace.
  4: [
    'compose_failed',
    'compose_feature_unsupported',
    'compose_output_invalid',
    'compose_project_in_use',
    'docker_info_failed',
    'docker_inspect_failed',
    'docker_output_invalid',
    'docker_remove_failed',
    'git_too_old',
    'process_unavailable',
    'proxy_ca_invalid',
    'proxy_config_invalid',
    'proxy_network_failed',
    'proxy_reload_failed',
    'proxy_start_failed',
    'proxy_stop_failed',
    'share_start_failed',
    'share_stop_failed',
    'share_tunnel_failed',
    'share_url_timeout',
  ],
  // The command line, ace.yaml or what they name is wrong: fix it and run again.
  2: [
    'arguments_invalid',
    'branch_invalid',
    'build_owner_invalid',
    'compose_file_invalid',
    'compose_services_missing',
    'confirmation_required',
    'data_deletion_not_authorized',
    'definition_path_invalid',
    'dependency_cycle',
    'deploy_command_invalid',
    'deploy_environment_path_invalid',
    'deploy_environment_unknown',
    'deploy_ref_invalid',
    'deploy_status_invalid',
    'directory_required',
    'endpoint_invalid',
    'endpoint_unknown',
    'host_cpus_invalid',
    'interactive_json_not_allowed',
    'legacy_opt_in_required',
    'manifest_invalid',
    'ops_command_invalid',
    'ops_confirmation_required',
    'share_confirmation_required',
    'share_auth_invalid',
    'share_hostname_invalid',
    'share_hostname_one_endpoint',
    'debug_invalid',
    'debug_service_unknown',
    'debug_terminal_undeclared',
    'debug_terminal_missing',
    'debug_index_unknown',
    'ops_environment_unknown',
    'ops_summary_invalid',
    'ops_task_unknown',
    'port_binding_invalid',
    'port_invalid',
    'ports_required',
    'project_name_invalid',
    'project_required',
    'reference_unknown',
    'repository_path_invalid',
    'repository_unknown',
    'resource_ownership_unknown',
    'resource_scope_invalid',
    'run_owner_invalid',
    'seed_volume_unknown',
    'service_unknown',
    'skill_install_home_required',
    'skill_install_root_invalid',
    'slot_request_invalid',
    'source_path_invalid',
    'stack_project_invalid',
    'startup_service_invalid',
    'task_arguments_not_allowed',
    'task_command_invalid',
    'task_cost_invalid',
    'task_environment_path_invalid',
    'task_host_files_invalid',
    'task_parallel_invalid',
    'task_repository_invalid',
    'task_shards_invalid',
    'task_unknown',
    'variable_invalid',
    'variable_placeholder_unknown',
    'variant_unknown',
    'volume_copy_invalid',
    'volume_key_unknown',
    'volume_move_confirmation_required',
    'volume_seed_confirmation_required',
    'volume_seed_invalid',
    'volume_source_invalid',
    'volume_unknown',
    'workspace_marker_invalid',
    'workspace_name_invalid',
    'workspace_root_invalid',
  ],
};

const exitPrecedence = [6, 130, 124, 5, 7, 1, 4, 2];

const exitCodeOf = new Map(
  Object.entries(exitCodes).flatMap(([code, identifiers]) =>
    identifiers.map((identifier): [string, number] => [identifier, Number(code)]),
  ),
);

function has(errors: RejectionError[], identifier: string): boolean {
  return errors.some(({ id }) => id === identifier);
}

// An error as one word: its identifier, then what it is about. The heading of a message that does
// not say the parameters itself.
function withParameters({ id, ...parameters }: RejectionError): string {
  return [id, ...Object.values(parameters)].join(':');
}

const placeholder = /\{error\.([a-zA-Z]+)\}/g;

// A template with its `{<scope>.<parameter>}` placeholders filled from `parameters`; a list reads
// as its items separated by commas and spaces.
export function fillTemplate(
  template: string,
  scope: string,
  parameters: Record<string, unknown>,
): string {
  return template.replace(new RegExp(`\\{${scope}\\.([a-zA-Z]+)\\}`, 'g'), (_, parameter) =>
    String(parameters[parameter] ?? '').replaceAll(',', ', '),
  );
}

export function exitCode(result: OperationResult<unknown>): number {
  if (result.success) {
    return 0;
  }

  const codes = new Set(result.errors.map(({ id }) => exitCodeOf.get(id) ?? 3));

  for (const code of exitPrecedence) {
    // `ace compose` ends as Compose did, unless something above already decided.
    if (code === 4 && has(result.errors, 'compose_command_failed')) {
      return result.details?.exitCode ?? 1;
    }

    if (codes.has(code)) {
      return code;
    }
  }

  return 3;
}

// A tool's own words, indented under the line that names it.
function toolWords(stderr: string, style: Style): string {
  return stderr
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => `\n    ${style.dim(line)}`)
    .join('');
}

// One error as a person reads it: its message, then what the report says about it.
function renderError(envelope: Envelope, error: RejectionError, style: Style): string {
  const { id } = error;

  const template =
    messages[`${id}:${error.reason}`] ??
    messages[id] ??
    'Check the project definition and selected operation.';

  const filled = template.search(placeholder) !== -1;

  const message = fillTemplate(template, 'error', error);

  // A message that names what the error is about is shown under the identifier alone.
  const label = filled ? id : withParameters(error);
  const heading = `${style.bad(style.bold(label))}: ${message}`;

  // A refused command line says what was wrong, then how the command goes.
  if (id === 'arguments_invalid' && envelope.report.arguments) {
    const { problem, usage } = envelope.report.arguments as {
      problem: string;
      usage: string | null;
    };

    const how = usage ? `Usage: ${style.action(usage)}` : `See ${style.action('ace help')}.`;

    return `${style.bad(style.bold(id))}: ${problem}\n  ${how}`;
  }

  // The details of a failure are the script's: this error has Git's, and the way to finish it.
  if (id === 'deploy_tag_push_failed' && envelope.report.tagPush) {
    const { command, stderr, reason } = envelope.report.tagPush as {
      command: string;
      stderr: string;
      reason?: string;
    };

    return `${heading}\n  ${style.action(command)}${toolWords(reason ?? stderr, style)}`;
  }

  if (
    id !== 'task_shard_failed' &&
    !envelope.result.success &&
    'details' in envelope.result &&
    envelope.result.details !== undefined
  ) {
    const { stderr, exitCode: childExitCode, tool } = envelope.result.details;
    const exited = childExitCode === null ? 'stopped' : `exited with code ${childExitCode}`;

    const said = toolWords(stderr ?? '', style);

    const who = tool ? `${tool} ${exited}` : exited.charAt(0).toUpperCase() + exited.slice(1);

    return `${heading}\n  ${who}${said ? ':' : '.'}${said}`;
  }

  return heading;
}

// A plan that would be refused still shows the whole plan above the reasons, and shards that ran
// show how each went.
function renderLead(envelope: Envelope, style: Style): string[] {
  const { plan, shards } = envelope.report;
  const planned = envelope.operation === 'Deploys.Plan' && plan ? plan : null;
  const plannedOps = envelope.operation === 'Ops.Plan' && plan ? plan : null;

  return [
    ...(planned ? renderDeployPlan(planned as DeployPlan, style) : []),
    ...(plannedOps ? renderOpsPlan(plannedOps as OpsPlan, style) : []),
    // Shards that ran show how each went above the reasons.
    ...(envelope.operation === 'Tasks.Run' && shards
      ? renderShardRun(shards as ShardRun, style)
      : []),
  ];
}

// Origin could not be read, but the deploys recorded here still show.
function renderPending(envelope: Envelope, errors: RejectionError[], style: Style): string[] {
  const { pendingDeploys } = envelope.report as {
    pendingDeploys?: Parameters<typeof renderPendingDeploys>[0];
  };

  return has(errors, 'deploy_history_unreachable')
    ? renderPendingDeploys(pendingDeploys ?? [], style)
    : [];
}

// The containers a task run could not prove gone, and whether the command itself ended well.
function renderUnproven(envelope: Envelope, errors: RejectionError[], style: Style): string[] {
  const { cleanupPending: pending, childExitCode } = envelope.report;

  if (!has(errors, 'cleanup_incomplete') || !Array.isArray(pending) || !pending.length) {
    return [];
  }

  return [
    ...(errors.length === 1 && childExitCode === 0
      ? ['  The command itself exited with code 0; only its cleanup is unproven.']
      : []),
    ...pending.map((name) => `  Not proven gone: ${style.dim(String(name))}`),
    `  Look for them with: ${style.action('docker ps -a --filter name=<name>')}`,
  ];
}

// What a failed cleanup left on disk: the paths it reports, or else the deploy's worktree.
function renderLeftBehind(envelope: Envelope, errors: RejectionError[], style: Style): string[] {
  const { worktree, cleanupRemaining: remaining } = envelope.report;

  if (Array.isArray(remaining) && remaining.length) {
    return remaining.map((path) => `  Left behind: ${style.dim(String(path))}`);
  }

  return worktree && has(errors, 'cleanup_incomplete')
    ? [`  Left behind: ${style.dim(String(worktree))}`]
    : [];
}

export function renderEnvelope(
  envelope: Envelope,
  json: boolean,
  style: Style = plainStyle,
): string {
  if (json) {
    return `${JSON.stringify(envelope)}\n`;
  }

  if (envelope.result.success) {
    return renderHuman(envelope, style);
  }

  const { errors } = envelope.result;
  const lines = errors.map((error) => renderError(envelope, error, style));

  return `${[
    ...renderLead(envelope, style),
    ...lines,
    ...renderPending(envelope, errors, style),
    ...renderUnproven(envelope, errors, style),
    ...renderLeftBehind(envelope, errors, style),
  ].join('\n')}\n`;
}
