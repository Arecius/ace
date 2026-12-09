import type { NoticeSink } from '@/core/notice.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';
import type { BuildDependencies } from '@/stacks/operations/build.ts';

type SharedBuildsInput = { docker: Docker; notice: NoticeSink; signal?: AbortSignal };

// What the images of one `up` are built with, here and in its startup tasks.
export function sharedBuilds(input: SharedBuildsInput): BuildDependencies {
  const { docker, notice, signal } = input;

  return { docker, slotsDir: ownSlotsDir, notice, signal };
}

function ownSlotsDir(): string {
  return slotPoolDir();
}
