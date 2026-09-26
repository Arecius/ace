import { fail, succeed, type OperationResult } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { ComposeModel } from './plan.ts';

// Label prefixes per section 16.3
const LABEL_PREFIX = 'dev.ace';

export type OwnershipLabels = Record<string, string>;

export type EndpointUrl = { scheme: string; host: string; port: number; path: string };

/**
 * Generate ownership labels for containers, networks, volumes, and images.
 * Per section 16.3: dev.ace.managed=true, installation, workspace, project.
 */
export function generateOwnershipLabels(
  installationId: string,
  workspaceId: string,
  projectId: string,
): OwnershipLabels {
  return {
    [`${LABEL_PREFIX}.managed`]: 'true',
    [`${LABEL_PREFIX}.installation`]: installationId,
    [`${LABEL_PREFIX}.workspace`]: workspaceId,
    [`${LABEL_PREFIX}.project`]: projectId,
  };
}

/**
 * Generate operation labels for task resources.
 * Per section 16.3: dev.ace.operation=<uuid>.
 */
export function generateOperationLabels(operationId: string): OwnershipLabels {
  return { [`${LABEL_PREFIX}.operation`]: operationId };
}

/**
 * Merge ownership and operation labels into a single label set.
 */
export function mergeLabels(
  ownership: OwnershipLabels,
  operation?: OwnershipLabels,
): OwnershipLabels {
  const merged = { ...ownership };

  if (operation) {
    Object.assign(merged, operation);
  }

  return merged;
}

/**
 * Construct a browser-visible endpoint URL from allocated port data.
 * Per section 15.3: uses the allocated host and port, percent-safe path handling,
 * and normal URL serialization. Endpoint paths are never commands.
 */
export function buildEndpointUrl(
  scheme: string,
  host: string,
  port: number,
  path: string,
): EndpointUrl {
  // Percent-safe path handling: normalize but do not interpret as commands.
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  return { scheme, host, port, path: normalizedPath };
}

/**
 * Serialize an endpoint URL to a browser-visible string.
 */
export function serializeEndpointUrl(url: EndpointUrl): string {
  // Construct URL string directly to handle implicit ports correctly.
  // The URL constructor strips implicit ports (443 for HTTPS, 80 for HTTP),
  // so we build the string manually to always include the explicit port.
  return `${url.scheme}://${url.host}:${url.port}${url.path}`;
}

/**
 * Check a Compose service for foreign/unmanaged resource declarations.
 * Per section 15.4: reject fixed container names, host networking,
 * external mutable volumes used by data-changing tasks.
 */
export function checkForeignResources(model: ComposeModel): OperationResult<string[]> {
  const errors: string[] = [];

  for (const [serviceName, service] of Object.entries(model.services)) {
    // Fixed container names are rejected for isolated workspaces.
    if (service.container_name) {
      errors.push(`fixed_container_name:${serviceName}`);
    }

    // Host networking is rejected for isolated workspaces.
    if (service.network_mode && service.network_mode.startsWith('host')) {
      errors.push(`host_networking:${serviceName}`);
    }

    // pid/ipc sharing with another service is rejected.
    if (service.pid && service.pid.startsWith('service:')) {
      errors.push(`pid_service:${serviceName}`);
    }

    if (service.ipc && service.ipc.startsWith('service:')) {
      errors.push(`ipc_service:${serviceName}`);
    }

    // volumes_from is rejected until additional dependency/isolation semantics are implemented.
    if (service.volumes_from) {
      errors.push(`volumes_from:${serviceName}`);
    }

    // Check named volumes for external mutable references.
    const serviceVolumes = (service.volumes ?? []) as Array<Record<string, unknown>>;

    for (const volume of serviceVolumes) {
      if (volume.type === 'volume' && typeof volume.source === 'string') {
        const volumeName = volume.source;

        // Check if it's an external mutable volume without explicit Ace ownership.
        const manifestVolume = model.volumes?.[volumeName];

        if (manifestVolume && manifestVolume.external === true) {
          errors.push(`external_volume:${serviceName}:${volumeName}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return fail(...errors);
  }

  return succeed([]);
}

/**
 * Deduplicate build owners from a runtime service list.
 * Per section 17.2: for each selected runtime service, resolve buildOwner;
 * validate owner existence, build definition, and shared image reference.
 */
export function deduplicateOwners(
  runtime: string[],
  manifest: Manifest,
  model: ComposeModel,
): OperationResult<string[]> {
  const builds = new Set<string>();

  for (const runtimeService of runtime) {
    let service = runtimeService;
    const visited = new Set<string>();

    // eslint-disable-next-line no-constant-condition -- intentional cycle-detection loop
    while (true) {
      if (visited.has(service)) {
        // Cycle detected — skip to avoid infinite loop.
        break;
      }

      visited.add(service);

      const buildOwner = manifest.services[service]?.buildOwner;

      if (!buildOwner || buildOwner === service) {
        // Self-owned or no owner: check if it has a build definition.
        if (model.services[service]?.build) {
          builds.add(service);
        }

        break;
      }

      service = buildOwner;
    }
  }

  return succeed([...builds]);
}

/**
 * Compute deduplicated source closure from runtime + build owners.
 * Per section 17.2: source closure is the union of repositories mapped to
 * runtime closure, build owners, invoked task targets, task prerequisites,
 * and the definition repository, then recursively requires. Deduplicate by
 * repository identity.
 */
export function computeSourceClosure(
  runtime: string[],
  buildOwners: string[],
  manifest: Manifest,
): string[] {
  const sources = new Set<string>();

  // Repositories mapped to runtime services.
  for (const service of runtime) {
    const repos = manifest.services[service]?.repositories ?? [];

    for (const repo of repos) {
      sources.add(repo);
    }
  }

  // Repositories mapped to build owners.
  for (const service of buildOwners) {
    const repos = manifest.services[service]?.repositories ?? [];

    for (const repo of repos) {
      sources.add(repo);
    }
  }

  // Definition repository.
  if (manifest.compose.definitionRepository) {
    sources.add(manifest.compose.definitionRepository);
  }

  // Task targets' repositories (not service names themselves).
  for (const task of Object.values(manifest.tasks)) {
    // Task's own repository if specified.
    if (task.repository) {
      sources.add(task.repository);
    }

    // Repositories of task prerequisites.
    for (const req of task.requires) {
      const repos = manifest.services[req]?.repositories ?? [];

      for (const repo of repos) {
        sources.add(repo);
      }
    }

    // Repositories of task target service.
    const targetRepos = manifest.services[task.service]?.repositories ?? [];

    for (const repo of targetRepos) {
      sources.add(repo);
    }
  }

  // Monorepo shortcut: single repo with path '.'.
  const repositoryEntries = Object.entries(manifest.repositories);

  if (repositoryEntries.length === 1 && repositoryEntries[0][1].path === '.') {
    sources.add(repositoryEntries[0][0]);
  }

  return [...sources];
}

/**
 * Recursively resolve repository requires and deduplicate.
 */
export function resolveRepositoryRequires(
  repositories: string[],
  manifest: Manifest,
): OperationResult<string[]> {
  const resolved = new Set<string>();
  const queue = [...repositories];

  while (queue.length > 0) {
    const repo = queue.shift()!;

    if (resolved.has(repo)) {
      // eslint-disable-next-line no-continue -- simple iteration skip
      continue;
    }

    const repoDef = manifest.repositories[repo];

    if (!repoDef) {
      return fail(`repository_unknown:${repo}`);
    }

    resolved.add(repo);

    for (const req of repoDef.requires) {
      queue.push(req);
    }
  }

  return succeed([...resolved]);
}

/**
 * Validate that endpoint service matches the port entry's service.
 * Per section 15.3: endpoint service must match the port entry.
 */
export function validateEndpointPortAlignment(manifest: Manifest): OperationResult<string[]> {
  const errors: string[] = [];

  for (const [endpointKey, endpoint] of Object.entries(manifest.endpoints)) {
    const portEntry = manifest.ports[endpoint.port];

    if (!portEntry) {
      errors.push(`port_unknown:${endpointKey}`);
    } else if (portEntry.service !== endpoint.service) {
      errors.push(`endpoint_port_mismatch:${endpointKey}`);

      // HTTP endpoints require TCP.
      if (endpoint.scheme === 'http' && portEntry.protocol !== 'tcp') {
        errors.push(`http_requires_tcp:${endpointKey}`);
      }
    } else if (endpoint.scheme === 'http' && portEntry.protocol !== 'tcp') {
      errors.push(`http_requires_tcp:${endpointKey}`);
    }
  }

  if (errors.length > 0) {
    return fail(...errors);
  }

  return succeed([]);
}

/**
 * Build endpoint bindings for a service from allocated port data.
 * Returns the set of environment variable assignments that should be injected.
 */
export function buildEndpointBindings(
  manifest: Manifest,
  serviceName: string,
  allocatedPorts: Record<string, number>,
): Array<{ service: string; variable: string; value: string }> {
  const bindings: Array<{ service: string; variable: string; value: string }> = [];

  // Map port keys to allocated ports for this service.
  const relevantPorts: Array<[string, { target: number; variable: string }]> = [];

  for (const [portKey, port] of Object.entries(manifest.ports)) {
    if (port.service === serviceName && allocatedPorts[portKey] !== undefined) {
      relevantPorts.push([portKey, port]);
    }
  }

  // Build endpoint URLs for services that have endpoints pointing to this service's ports.
  const relevantEndpoints: Array<[string, { scheme: string; path: string }]> = [];

  for (const [endpointKey, endpoint] of Object.entries(manifest.endpoints)) {
    const portEntry = manifest.ports[endpoint.port];

    if (portEntry?.service === serviceName) {
      relevantEndpoints.push([endpointKey, endpoint]);
    }
  }

  // For each port binding, create an ACE_PORT_* variable.
  for (const [portKey, port] of relevantPorts) {
    const allocatedPort = allocatedPorts[portKey];

    bindings.push({
      service: serviceName,
      variable: port.variable,
      value: String(allocatedPort),
    });
  }

  // For each endpoint, create an environment binding if declared.
  for (const envBinding of manifest.environmentBindings) {
    if (envBinding.service === serviceName) {
      const endpoint = manifest.endpoints[envBinding.endpoint];

      if (endpoint) {
        const portEntry = manifest.ports[endpoint.port];

        if (portEntry?.service === serviceName) {
          const allocatedPort =
            allocatedPorts[
              Object.entries(manifest.ports).find(([, p]) => p === portEntry)?.[0] ?? ''
            ];

          if (allocatedPort !== undefined) {
            const url = buildEndpointUrl(
              endpoint.scheme,
              portEntry.host ?? '127.0.0.1',
              allocatedPort,
              endpoint.path,
            );

            bindings.push({
              service: serviceName,
              variable: envBinding.variable,
              value: serializeEndpointUrl(url),
            });
          }
        }
      }
    }
  }

  return bindings;
}

/**
 * Planned resource descriptor for name-conflict checking.
 */
export type PlannedResource = { kind: string; name: string };

/**
 * Existing resource descriptor with optional labels.
 */
export type ExistingResource = {
  kind: string;
  name: string;
  labels?: Record<string, string>;
};

/**
 * Check planned resources against existing objects for foreign same-name conflicts.
 * Per section 16.3: a matching name is not proof of ownership; check labels.
 * Fails with `foreign_resource_conflict:<kind>:<name>` for every existing object
 * that shares a planned name but does not carry our exact ownership labels.
 */
export function checkNameConflicts(
  planned: PlannedResource[],
  existing: ExistingResource[],
  labels: OwnershipLabels,
): OperationResult<void> {
  const errors: string[] = [];

  for (const plannedResource of planned) {
    // Find existing objects with the same kind and name.
    const matchingExisting = existing.filter(
      (e) => e.kind === plannedResource.kind && e.name === plannedResource.name,
    );

    for (const existingResource of matchingExisting) {
      // Check if it has our exact labels — ours, OK.
      const isOurs = owns(existingResource.labels, labels);

      if (!isOurs) {
        // No matching labels or partial match: foreign resource conflict.
        errors.push(`foreign_resource_conflict:${plannedResource.kind}:${plannedResource.name}`);
      }
    }
  }

  if (errors.length > 0) {
    return fail(...errors);
  }

  return succeed(undefined);
}

/**
 * Check whether existing labels carry our exact ownership labels.
 * Per section 16.3: a matching name is not proof of ownership; the 4
 * ownership labels (managed, installation, workspace, project) must
 * all be present and match exactly.
 */
export function owns(
  existingLabels: Record<string, string> | undefined,
  ourLabels: OwnershipLabels,
): boolean {
  if (!existingLabels) {
    return false;
  }

  // Verify all our labels are present and match.
  const allLabelsMatch = Object.entries(ourLabels).every(
    ([key, value]) => existingLabels[key] === value,
  );

  // Verify we have all our label keys present.
  const hasOurLabels = Object.keys(ourLabels).every((key) => existingLabels[key] !== undefined);

  return allLabelsMatch && hasOurLabels;
}

/**
 * Extract labels from a Docker inspection payload, whether nested under
 * Config.Labels (containers) or flat (volumes, networks).
 */
function inspectionLabels(item: {
  Labels?: Record<string, string> | null;
  Config?: { Labels?: Record<string, string> | null };
}): Record<string, string> | undefined {
  return item.Config?.Labels ?? item.Labels ?? undefined;
}

/**
 * Refuse foreign resources discovered by the workspace's compose project label.
 * Per section 16.3: before issuing any compose stop/down, list containers
 * (and, for down, networks) carrying the compose project label and refuse
 * with `foreign_resource_conflict:<kind>:<name>` for any that lack our exact
 * ownership labels. No compose command is issued when this fails.
 */
export async function refuseForeignByLabel({
  inspection,
  kind,
  composeProject,
  ownership,
}: {
  inspection: DockerInspection;
  kind: 'container' | 'network';
  composeProject: string;
  ownership: OwnershipLabels;
}): Promise<OperationResult<void>> {
  const listed = await inspection.listByLabel(kind, `com.docker.compose.project=${composeProject}`);

  if (!listed.success) {
    return listed;
  }

  const planned: PlannedResource[] = [];
  const existing: ExistingResource[] = [];

  for (const item of listed.data) {
    const name = (item.Name ?? item.Id ?? '').replace(/^\//, '');

    planned.push({ kind, name });
    existing.push({ kind, name, labels: inspectionLabels(item) });
  }

  return checkNameConflicts(planned, existing, ownership);
}

/**
 * Verify that the plan/apply input hash matches the current state.
 * Per section 17.4: reject if files changed between planning and applying;
 * compare a manifest/input hash under the operation lock.
 */
export function verifyInputHash(plannedHash: string, currentHash: string): OperationResult<void> {
  if (plannedHash !== currentHash) {
    return fail('definition_changed');
  }

  return succeed(undefined);
}
