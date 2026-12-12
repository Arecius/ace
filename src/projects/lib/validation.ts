import { printable } from '@/core/text.ts';
import { cyclePath } from '@/core/graph.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { endpointDomainValid, normalizeEndpointDomain, resolveEndpointHost } from './domain.ts';
import { placeholdersKnown } from './variables.ts';

const reservedEnvironmentName = /^ACE_/;
// Ports kept their ACE_PORT_ names from before projects could name variables themselves.
const legacyPortVariable = /^ACE_PORT_[A-Z0-9_]+$/;
const endpointKeyPattern = /^[a-z][a-z0-9_-]*$/;

// The ACE_URL_* variable an endpoint key is published as.
export function endpointVariableName(key: string): string {
  return `ACE_URL_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

// The ACE_HOST_* variable a domain-backed endpoint key is published as.
export function endpointHostVariableName(key: string): string {
  return `ACE_HOST_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function validateRepositoryReferences(manifest: Manifest, errors: string[]): void {
  const graph = Object.fromEntries(
    Object.entries(manifest.repositories).map(([key, repository]) => [key, repository.requires]),
  );

  if (
    Object.values(manifest.repositories).some((repository) =>
      repository.requires.some((key) => !graph[key]),
    )
  ) {
    errors.push('repository_unknown');
  }

  if (cyclePath(Object.keys(graph), graph)) {
    errors.push('dependency_cycle');
  }
}

const relativeScript = (script: string) =>
  !script.startsWith('/') && !script.split('/').includes('..');

// Exactly one of argv and script; a script is a relative path without `..` segments.
function validCommand({ argv, script }: { argv?: string[]; script?: string }): boolean {
  if ((argv === undefined) === (script === undefined)) {
    return false;
  }

  return script === undefined || relativeScript(script);
}

// A task's script also goes with no targetedArgv.
function validTaskCommand(task: Manifest['tasks'][string]): boolean {
  return validCommand(task) && (task.script === undefined || task.targetedArgv === undefined);
}

// A summary is one line with something to show, and only an `argv` task has one: a script's comes
// from its header.
function validSummary({ script, summary }: { script?: string; summary?: string }): boolean {
  return (
    summary === undefined ||
    (script === undefined && /^.*\S.*$/.test(summary) && printable(summary).trim() !== '')
  );
}

function validateDeployReferences(manifest: Manifest, errors: string[]): void {
  for (const deploy of Object.values(manifest.deploy)) {
    if (!validCommand(deploy)) {
      errors.push('deploy_command_invalid');
    }

    for (const task of Object.values(deploy.ops)) {
      if (!validCommand(task) || task.script === '') {
        errors.push('ops_command_invalid');
      }

      if (!validSummary(task)) {
        errors.push('ops_summary_invalid');
      }
    }

    if (deploy.status !== undefined && (!deploy.status || !relativeScript(deploy.status))) {
      errors.push('deploy_status_invalid');
    }

    if (deploy.repository && !manifest.repositories[deploy.repository]) {
      errors.push('repository_unknown');
    }
  }
}

// The tasks a task needs: its dependencies, and the tasks its shards run before and after them.
function taskEdges(task: Manifest['tasks'][string]): string[] {
  const { shardSetup, shardTeardown } = task.parallel ?? {};

  return [...task.dependsOn, ...[shardSetup, shardTeardown].filter((key) => key !== undefined)];
}

function validateTaskReferences(manifest: Manifest, errors: string[]): void {
  const taskGraph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([key, task]) => [key, taskEdges(task)]),
  );

  if (Object.values(taskGraph).some((edges) => edges.some((key) => !taskGraph[key]))) {
    errors.push('task_unknown');
  }

  if (cyclePath(Object.keys(taskGraph), taskGraph)) {
    errors.push('dependency_cycle');
  }

  for (const task of Object.values(manifest.tasks)) {
    if (!validTaskCommand(task)) {
      errors.push('task_command_invalid');
    }

    // Shards run unattended, side by side, each in a container of its own with its limits: none of
    // them, their setup or teardown can have the terminal, and none can exec in a shared service.
    const shardSteps = [task.parallel?.shardSetup, task.parallel?.shardTeardown];

    if (
      task.parallel &&
      (task.interactive ||
        task.mode === 'exec' ||
        shardSteps.some((key) => key !== undefined && manifest.tasks[key]?.interactive))
    ) {
      errors.push('task_parallel_invalid');
    }

    // A mount goes on a container of the task's own, made for the arguments of this one run.
    if (
      task.hostFiles &&
      (task.mode === 'exec' || task.parallel !== undefined || task.forwardArgs !== 'append')
    ) {
      errors.push('task_host_files_invalid');
    }

    // A shard holds its own cpus, so a parallel task declares them in its parallel block; memory
    // alone takes nothing from the pool.
    if (
      (task.parallel && (task.cpus !== undefined || task.memory !== undefined)) ||
      (task.memory !== undefined && task.cpus === undefined)
    ) {
      errors.push('task_cost_invalid');
    }

    const serviceRepositories = manifest.services[task.service]?.repositories ?? [];

    if (task.repository && !manifest.repositories[task.repository]) {
      errors.push('repository_unknown');
    }

    if (task.repository && !serviceRepositories.includes(task.repository)) {
      errors.push('task_repository_invalid');
    }

    if (
      task.environmentFiles.length &&
      Object.keys(manifest.repositories).length &&
      !task.repository &&
      serviceRepositories.length !== 1
    ) {
      errors.push('task_repository_ambiguous');
    }

    if (Object.keys(task.environment).some((key) => reservedEnvironmentName.test(key))) {
      errors.push('environment_reserved');
    }
  }
}

function validateManifestReferences(manifest: Manifest, errors: string[]): void {
  const { repositories, services, tasks, endpoints, ports, startup, compose, defaults } = manifest;

  if (
    Object.values(services).some((service) =>
      service.repositories.some((key) => !repositories[key]),
    ) ||
    (compose.definitionRepository && !repositories[compose.definitionRepository])
  ) {
    errors.push('repository_unknown');
  }

  if (startup.tasks.some((key) => !tasks[key])) {
    errors.push('task_unknown');
  }

  for (const endpoint of Object.values(endpoints)) {
    const port = ports[endpoint.port];

    if (!port || port.service !== endpoint.service || port.protocol !== 'tcp') {
      errors.push('endpoint_invalid');
    }
  }

  if (defaults.endpoint && !endpoints[defaults.endpoint]) {
    errors.push('endpoint_invalid');
  }

  if (defaults.services.some((key) => services[key]?.kind === 'oneshot')) {
    errors.push('startup_service_invalid');
  }

  // Only a workspace's own volume can be seeded: an external one is shared, not copied.
  if (
    Object.values(manifest.resources.volumes).some(
      (volume) => volume.seed !== undefined && volume.scope !== 'workspace',
    )
  ) {
    errors.push('volume_seed_invalid');
  }

  const variables = Object.values(ports).flatMap((port) => (port.variable ? [port.variable] : []));

  if (new Set(variables).size !== variables.length) {
    errors.push('port_invalid');
  }

  // Two keys for one service, target and protocol would be handed the same host port.
  const bindings = Object.values(ports).map(
    (port) => `${port.service}:${port.target}/${port.protocol}`,
  );

  if (new Set(bindings).size !== bindings.length) {
    errors.push('port_invalid');
  }

  const endpointKeys = Object.keys(endpoints);

  if (
    endpointKeys.some((key) => !endpointKeyPattern.test(key)) ||
    new Set(endpointKeys.map(endpointVariableName)).size !== endpointKeys.length
  ) {
    errors.push('endpoint_invalid');
  }

  validateEndpointDomains(manifest, errors);
}

// Checks each endpoint's domain pattern, scheme/tls consistency, and hostname uniqueness.
function validateEndpointDomains(manifest: Manifest, errors: string[]): void {
  const keys = Object.keys(manifest.endpoints);

  if (keys.some((key) => !endpointDomainValid(manifest, key))) {
    errors.push('endpoint_invalid');

    return;
  }

  for (const workspace of ['default', 'workspace']) {
    const hosts = new Set<string>();

    for (const key of keys) {
      const domain = normalizeEndpointDomain(manifest.endpoints[key].domain);

      if (domain) {
        const host = resolveEndpointHost(manifest, key, workspace);

        if (!host || hosts.has(host)) {
          errors.push('endpoint_invalid');
        } else {
          hosts.add(host);
        }
      }
    }
  }
}

function validateVariables(manifest: Manifest, errors: string[]): void {
  const portVariables = Object.values(manifest.ports).flatMap((port) =>
    port.variable ? [port.variable] : [],
  );

  const variantValues = Object.values(manifest.variants).map((variant) => variant.variables);
  const projectNames = [manifest.variables, ...variantValues].flatMap(Object.keys);

  if (
    portVariables.some(
      (name) => reservedEnvironmentName.test(name) && !legacyPortVariable.test(name),
    ) ||
    projectNames.some((name) => reservedEnvironmentName.test(name))
  ) {
    errors.push('variable_name_reserved');
  }

  if (projectNames.some((name) => portVariables.includes(name))) {
    errors.push('variable_invalid');
  }

  const values = [manifest.variables, ...variantValues].flatMap(Object.values);

  if (values.some((value) => !placeholdersKnown(manifest, value))) {
    errors.push('variable_placeholder_unknown');
  }
}

// A debugger says how it is reached (a terminal, a port, or both), its port is a declared TCP
// port and its variant a declared one.
function validateDebug(manifest: Manifest, errors: string[]): void {
  const { debug, ports, variants } = manifest;

  const invalid = Object.values(debug).some(
    ({ terminal, port, variant }) =>
      (!terminal && port === undefined) ||
      (port !== undefined && ports[port]?.protocol !== 'tcp') ||
      (variant !== undefined && !variants[variant]),
  );

  if (invalid) {
    errors.push('debug_invalid');
  }
}

export function validateReferences(manifest: Manifest): string[] {
  const errors: string[] = [];

  validateRepositoryReferences(manifest, errors);
  validateTaskReferences(manifest, errors);
  validateManifestReferences(manifest, errors);
  validateDeployReferences(manifest, errors);
  validateVariables(manifest, errors);
  validateDebug(manifest, errors);

  return [...new Set(errors)];
}
