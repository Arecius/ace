import type { Docker } from '@/docker/lib/client.ts';
import { FetchVolumeSizes } from '@/docker/operations/fetchVolumeSizes.ts';
import type { InitVolume } from '@/projects/operations/planInit.ts';

export type SizedVolume = { name: string; size: string | null };

// What each volume of the draft takes on disk, as Docker words it (`1.2GB`); null when Docker
// cannot say, or the volume is not one of Compose's. Docker is asked once.
export async function seedVolumeSizes(
  docker: Pick<Docker, 'command'>,
  volumes: InitVolume[],
): Promise<SizedVolume[]> {
  const sizes = await FetchVolumeSizes.execute({ docker });

  return volumes.map(({ name, composeVolume }) => ({
    name,
    size: (composeVolume && sizes.get(composeVolume)) || null,
  }));
}
