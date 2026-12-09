// Whether containers were made from the definition Compose would run now, by the hash Compose
// labels each container with.
import type { Inspection } from '@/infrastructure/docker.ts';
import { inspectedLabels } from '@/stacks/lib/runningServices.ts';

// What `compose config --hash` prints, a service and its hash a line; null for anything else.
export function parseHashes(stdout: string): Map<string, string> | null {
  const lines = stdout.trim().split('\n');
  const pairs = lines.map((line) => line.trim().split(/\s+/));
  const hashes = new Map(pairs.map(([service, hash]) => [service, hash]));
  const whole = pairs.every((parts) => parts.length === 2) && hashes.size === lines.length;

  return whole ? hashes : null;
}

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
