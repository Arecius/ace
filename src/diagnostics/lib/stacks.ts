import type { Inspection } from '@/infrastructure/docker.ts';
import { newestCreation } from '@/workspaces/stackOwner.ts';

const workingDirectoryLabel = 'com.docker.compose.project.working_dir';

export function workingDirectories(containers: Inspection[]): Map<string, string[]> {
  const directories = new Map<string, string[]>();

  for (const container of containers) {
    const labels = container.Config?.Labels ?? {};
    const stack = labels['com.docker.compose.project'];
    const ranFrom = labels[workingDirectoryLabel];

    if (stack) {
      directories.set(stack, [...(directories.get(stack) ?? []), ...(ranFrom ? [ranFrom] : [])]);
    }
  }

  return directories;
}

export function unknownStacks(
  objects: Map<string, { volumes: Inspection[]; networks: Inspection[] }>,
) {
  return [...objects]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([composeProject, { volumes, networks }]) => {
      const volumeNames = volumes.flatMap(({ Name }) => (Name ? [Name] : [])).sort();
      const networkNames = networks.flatMap(({ Name }) => (Name ? [Name] : [])).sort();

      return {
        composeProject,
        volumes: volumeNames,
        networks: networkNames,
        measured: newestCreation([
          ...volumes.map((v) => v.CreatedAt),
          ...networks.map((n) => n.Created),
        ]),
      };
    });
}

export function collectUnknown(
  objects: Map<string, { volumes: Inspection[]; networks: Inspection[] }>,
  listed: Inspection[],
  kind: 'volume' | 'network',
  existing: Set<string>,
  directories: Map<string, string[]>,
  ownerOf: (stack: string) => string,
): Map<string, { volumes: Inspection[]; networks: Inspection[] }> {
  const collected = new Map(objects);

  for (const object of listed) {
    const stack = object.Labels?.['com.docker.compose.project'];

    if (stack && !existing.has(stack) && !directories.has(stack) && ownerOf(stack) === 'unknown') {
      const held = collected.get(stack) ?? { volumes: [], networks: [] };
      const key = kind === 'volume' ? 'volumes' : 'networks';
      collected.set(stack, { ...held, [key]: [...held[key], object] });
    }
  }

  return collected;
}
