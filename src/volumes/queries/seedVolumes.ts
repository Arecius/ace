import type { Docker } from '@/docker/docker.ts';
import { ListVolumes } from '@/docker/operations/listVolumes.ts';
import { baseLabel, checkoutLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import type { Snapshot } from '@/volumes/operations/release.ts';

export type SeedVolume = Snapshot & { role: string; base: string };

export async function seedVolumes({ docker }: { docker: Docker }): Promise<SeedVolume[]> {
  const composeProjectLabel = 'com.docker.compose.project';

  const listed = await ListVolumes.execute({
    docker,
    label: roleLabel,
    labels: [roleLabel, baseLabel, stackLabel, composeProjectLabel, checkoutLabel],
  });

  return listed.map(({ name, labels }) => ({
    name,
    role: labels[roleLabel],
    base: labels[baseLabel],
    stack: labels[stackLabel] || labels[composeProjectLabel],
    checkout: labels[checkoutLabel] ?? '',
  }));
}
