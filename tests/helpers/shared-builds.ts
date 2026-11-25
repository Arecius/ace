import type { NoticeSink } from '@/core/notice.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { createBuild } from '@/stacks/operations/build.ts';
import { inputHash } from '@/stacks/lib/build-inputs.ts';

// Stacks.Build on a trace nobody reads, with the hash of the build inputs beside it, for the tests
// that look at what the builds do to Docker and the slot pool.
export function createSharedBuilds({
  docker,
  slotsDir,
  notice,
  signal,
}: {
  docker: Docker;
  slotsDir: () => string;
  notice: NoticeSink;
  signal?: AbortSignal;
}) {
  const Build = createBuild({
    docker,
    slotsDir,
    notice,
    signal,
    trace: {
      invocationId: crypto.randomUUID(),
      projectId: null,
      workspaceId: null,
      report: {},
      emit: () => {},
    },
  });

  return { prepare: Build.execute, inputHash };
}
