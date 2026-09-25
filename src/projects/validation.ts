import { cyclePath } from '@/workspaces/selection.ts';
import type { Manifest } from './schemas.ts';

const reservedEnvironmentName = /^ACE_/;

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

function validateTaskReferences(manifest: Manifest, errors: string[]): void {
  const taskGraph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([key, task]) => [key, task.dependsOn]),
  );

  if (Object.values(manifest.tasks).some((task) => task.dependsOn.some((key) => !taskGraph[key]))) {
    errors.push('task_unknown');
  }

  if (cyclePath(Object.keys(taskGraph), taskGraph)) {
    errors.push('dependency_cycle');
  }

  for (const task of Object.values(manifest.tasks)) {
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

  if (startup.tasks.some((key) => tasks[key]?.effect !== 'idempotent-bootstrap')) {
    errors.push('startup_task_unsafe');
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

  const variables = Object.values(ports).map((port) => port.variable);

  if (new Set(variables).size !== variables.length) {
    errors.push('port_invalid');
  }

  for (const binding of manifest.environmentBindings) {
    if (!endpoints[binding.endpoint]) {
      errors.push('endpoint_invalid');
    }

    if (reservedEnvironmentName.test(binding.variable)) {
      errors.push('environment_reserved');
    }
  }
}

export function validateReferences(manifest: Manifest): string[] {
  const errors: string[] = [];

  validateRepositoryReferences(manifest, errors);
  validateTaskReferences(manifest, errors);
  validateManifestReferences(manifest, errors);

  return [...new Set(errors)];
}
