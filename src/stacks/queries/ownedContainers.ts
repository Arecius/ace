import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

// The containers of the workspace's Compose project. A refusal is Docker's, as a rejection.
export function ownedContainers(
  inspection: DockerInspection,
  context: DerivedContext,
): Promise<Inspection[]> {
  return inspection.listByLabel(
    'container',
    `com.docker.compose.project=${context.composeProject}`,
  );
}
