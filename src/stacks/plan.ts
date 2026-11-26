import { reject } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { closure } from '@/core/graph.ts';
import type { ComposeModel } from '@/infrastructure/compose-model.ts';

export type Plan = {
  roots: string[];
  runtime: string[];
  builds: string[];
  repositories: string[];
};

function serviceDependencies(model: ComposeModel): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(model.services).map(([key, service]) => [
      key,
      Array.isArray(service.depends_on)
        ? service.depends_on
        : Object.keys(service.depends_on ?? {}),
    ]),
  );
}

function declaredServiceReferences(manifest: Manifest, roots: string[]): string[] {
  return [
    ...roots,
    ...manifest.defaults.services,
    ...Object.keys(manifest.services),
    ...Object.values(manifest.services).flatMap((service) =>
      service.buildOwner ? [service.buildOwner] : [],
    ),
    ...Object.values(manifest.tasks).flatMap((task) => [task.service, ...task.requires]),
    ...Object.values(manifest.ports).map((port) => port.service),
    ...Object.values(manifest.endpoints).map((endpoint) => endpoint.service),
  ];
}

function hasBuildOwnerCycle(manifest: Manifest): boolean {
  const owners = Object.fromEntries(
    Object.entries(manifest.services).map(([key, service]) => [
      key,
      service.buildOwner && service.buildOwner !== key ? [service.buildOwner] : [],
    ]),
  );

  const result = closure(Object.keys(owners), owners);

  return !result.success && result.errors.some(({ id }) => id === 'dependency_cycle');
}

function validateComposeDependencies(model: ComposeModel): string | null {
  const dependencies = closure(Object.keys(model.services), serviceDependencies(model));

  if (dependencies.success) {
    return null;
  }

  return dependencies.errors.some(({ id }) => id === 'dependency_cycle')
    ? 'dependency_cycle'
    : 'service_unknown';
}

function validateModelReferences(
  manifest: Manifest,
  model: ComposeModel,
  roots: string[],
): string | null {
  const dependencyError = validateComposeDependencies(model);

  if (dependencyError) {
    return dependencyError;
  }

  if (declaredServiceReferences(manifest, roots).some((key) => !model.services[key])) {
    return 'service_unknown';
  }

  if (Object.keys(manifest.resources.volumes).some((key) => !model.volumes[key])) {
    return 'volume_unknown';
  }

  if (hasBuildOwnerCycle(manifest)) {
    return 'dependency_cycle';
  }

  for (const [key, service] of Object.entries(manifest.services)) {
    if (service.buildOwner) {
      const owner = model.services[service.buildOwner];
      const consumer = model.services[key];

      if (
        !owner?.build ||
        (key !== service.buildOwner && (!consumer.image || consumer.image !== owner.image))
      ) {
        return 'build_owner_invalid';
      }
    }
  }

  return null;
}

function buildOwnership(
  runtime: string[],
  manifest: Manifest,
  model: ComposeModel,
): { builds: string[]; sources: string[] } {
  const builds = new Set<string>();
  const sources = new Set<string>();

  for (const runtimeService of runtime) {
    let service = runtimeService;
    let owner = manifest.services[service]?.buildOwner;

    while (owner && owner !== service) {
      sources.add(owner);
      service = owner;
      owner = manifest.services[service]?.buildOwner;
    }

    if (owner || model.services[service].build) {
      builds.add(service);
      sources.add(service);
    }
  }

  return { builds: [...builds], sources: [...sources] };
}

function repositoryRoots(runtime: string[], buildSources: string[], manifest: Manifest): string[] {
  const sources = [...runtime, ...buildSources].flatMap(
    (key) => manifest.services[key]?.repositories ?? [],
  );

  if (manifest.compose.definitionRepository) {
    sources.push(manifest.compose.definitionRepository);
  }

  const repositories = Object.entries(manifest.repositories);

  if (repositories.length === 1 && repositories[0][1].path === '.') {
    sources.push(repositories[0][0]);
  }

  return [...new Set(sources)];
}

// The services or repositories a closure reaches; a cycle or an unknown reference is a rejection.
function closureOf(roots: string[], graph: Record<string, string[]>): string[] {
  const reached = closure(roots, graph);

  return reached.success ? reached.data : reject(...reached.errors);
}

export function plan(manifest: Manifest, model: ComposeModel, roots: string[]): Plan {
  const modelError = validateModelReferences(manifest, model, roots);

  if (modelError) {
    return reject(modelError);
  }

  const runtime = closureOf(roots, serviceDependencies(model));
  const ownership = buildOwnership(runtime, manifest, model);

  const repositories = closureOf(
    repositoryRoots(runtime, ownership.sources, manifest),
    Object.fromEntries(
      Object.entries(manifest.repositories).map(([key, repository]) => [key, repository.requires]),
    ),
  );

  return { roots, runtime, builds: ownership.builds, repositories };
}
