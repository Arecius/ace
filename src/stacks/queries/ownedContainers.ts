import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import type { DockerInspection, Inspection } from '@/docker/lib/client.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

// The containers of the workspace's Compose project. A refusal is Docker's, as a rejection.
export function ownedContainers(
  inspection: DockerInspection,
  context: DerivedContext,
): Promise<Inspection[]> {
  return ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: context.composeProject,
  });
}
