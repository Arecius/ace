// Whether containers were made from the definition Compose would run now, by the hash Compose
// labels each container with.
import type { Inspection } from '@/docker/docker.ts';
import { inspectedLabels } from '@/stacks/lib/runningServices.ts';

// The services with a container made from another definition. A container or service that
// carries no hash says nothing.
export function changedServices(expected: Map<string, string>, containers: Inspection[]): string[] {
  const changed = containers.flatMap((container) => {
    const labels = inspectedLabels(container) ?? {};
    const service = labels['com.docker.compose.service'];
    const made = labels['com.docker.compose.config-hash'];
    const now = expected.get(service);

    return made && now && made !== now ? [service] : [];
  });

  return [...new Set(changed)].sort();
}
