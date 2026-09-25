import { z } from 'zod';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { closure } from '@/workspaces/selection.ts';

const volume = z
  .object({
    type: z.string(),
    source: z.string().optional(),
    target: z.string(),
    read_only: z.boolean().optional(),
  })
  .passthrough();

const resource = z
  .object({
    name: z.string().optional(),
    external: z.boolean().optional(),
    labels: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const ComposeSchema = z
  .object({
    services: z.record(
      z.string(),
      z
        .object({
          image: z.string().optional(),
          build: z
            .union([
              z.string(),
              z
                .object({
                  context: z.string().optional(),
                  labels: z.record(z.string(), z.string()).optional(),
                })
                .passthrough(),
            ])
            .optional(),
          depends_on: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]).optional(),
          volumes: z.array(volume).optional(),
          ports: z
            .array(
              z
                .object({
                  target: z.number(),
                  published: z.union([z.string(), z.number()]).optional(),
                  host_ip: z.string().optional(),
                  protocol: z.string().optional(),
                })
                .passthrough(),
            )
            .optional(),
          labels: z.record(z.string(), z.string()).optional(),
          environment: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
            .optional(),
          healthcheck: z.object({ disable: z.boolean().optional() }).passthrough().optional(),
          profiles: z.array(z.string()).optional(),
          container_name: z.string().optional(),
          network_mode: z.string().optional(),
          pid: z.string().optional(),
          ipc: z.string().optional(),
          volumes_from: z.unknown().optional(),
        })
        .passthrough(),
    ),
    volumes: z.record(z.string(), resource).default({}),
    networks: z.record(z.string(), resource).default({}),
  })
  .passthrough();

export type ComposeModel = z.infer<typeof ComposeSchema>;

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
    ...manifest.environmentBindings.map((binding) => binding.service),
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

  return !result.success && result.errors.includes('dependency_cycle');
}

function validateComposeDependencies(model: ComposeModel): string | null {
  const dependencies = closure(Object.keys(model.services), serviceDependencies(model));

  if (dependencies.success) {
    return null;
  }

  return dependencies.errors.includes('dependency_cycle') ? 'dependency_cycle' : 'service_unknown';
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

  const referencedVolumes = [
    ...Object.keys(manifest.resources.volumes),
    ...Object.values(manifest.tasks).flatMap((task) => task.affectedVolumes ?? []),
  ];

  if (referencedVolumes.some((key) => !model.volumes[key])) {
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

export function plan(
  manifest: Manifest,
  model: ComposeModel,
  roots: string[],
): OperationResult<Plan> {
  const modelError = validateModelReferences(manifest, model, roots);

  if (modelError) {
    return fail(modelError);
  }

  const runtime = closure(roots, serviceDependencies(model));

  if (!runtime.success) {
    return runtime;
  }

  const ownership = buildOwnership(runtime.data, manifest, model);

  const repositories = closure(
    repositoryRoots(runtime.data, ownership.sources, manifest),
    Object.fromEntries(
      Object.entries(manifest.repositories).map(([key, repository]) => [key, repository.requires]),
    ),
  );

  return repositories.success
    ? succeed({
        roots,
        runtime: runtime.data,
        builds: ownership.builds,
        repositories: repositories.data,
      })
    : repositories;
}
