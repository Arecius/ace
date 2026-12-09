import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { PlannedResource } from '@/stacks/lib/ownership.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { sameVariant } from '@/stacks/lib/variants.ts';

// No command line services (or `all`) means the manifest's default services.
export function selectRoots({ manifest }: DerivedContext, services: string[]): string[] {
  if (!services.length || services[0] === 'all') {
    return manifest.defaults.services;
  }

  return services;
}

// What Docker and Compose say when an object they are asked to create is already there.
const nameConflict = /already exists|already in use|Conflict\. The (container )?name/i;

export function isNameConflict(stderr: string): boolean {
  return nameConflict.test(stderr);
}

// The objects `up` would create for these services: their containers, and the volumes and networks
// the stack owns (not the external ones).
export function plannedResources(
  model: ComposeModel,
  composeProject: string,
  runtime: string[],
): PlannedResource[] {
  const containers = runtime.map((service) => ({
    kind: 'container',
    name: `${composeProject}-${service}-1`,
  }));

  return [
    ...containers,
    ...ownedResources('volume', model.volumes, composeProject),
    ...ownedResources('network', model.networks, composeProject),
  ];
}

function ownedResources(
  kind: 'volume' | 'network',
  entries: ComposeModel['volumes'],
  composeProject: string,
): PlannedResource[] {
  return Object.entries(entries)
    .filter(([, resource]) => !resource.external)
    .map(([key, resource]) => ({ kind, name: resource.name ?? `${composeProject}_${key}` }));
}

// A running stack asked for a variant other than the one its containers carry.
export function variantChanged({ variant, runningVariant }: DerivedContext): boolean {
  return runningVariant !== null && !sameVariant(variant, runningVariant);
}
