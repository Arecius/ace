import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import type { InitVolume } from '@/projects/operations/planInit.ts';
import { seedVolumeSizes } from '@/projects/queries/seedVolumeSizes.ts';

type FetchSeedVolumeSizesInput = { docker: Pick<Docker, 'command'>; volumes: InitVolume[] };

/**
 * Projects.FetchSeedVolumeSizes: measures the draft's seed candidates in plain Compose's volumes.
 *
 * @returns The draft volume names and their sizes, with a null size when Docker cannot give one.
 */
export const FetchSeedVolumeSizes = operation({
  name: 'Projects.FetchSeedVolumeSizes',
  process({ docker, volumes }: FetchSeedVolumeSizesInput) {
    return seedVolumeSizes(docker, volumes);
  },
});
