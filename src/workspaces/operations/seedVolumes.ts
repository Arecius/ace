import { Prepare } from '@/stacks/operations/prepare.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { operation } from '@/core/operation.ts';
import type { NoticeSink } from '@/core/notice.ts';
import type { Docker, DockerInspection, Compose } from '@/docker/docker.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { Seed, type SeededVolume, type SeedStrategy } from '@/volumes/operations/seed.ts';
import { derivedIfExists } from '@/workspaces/queries/derivedIfExists.ts';
import { ignored } from '@/workspaces/lib/ignored.ts';

type SeedWorkspaceVolumesInput = {
  compose: Compose;
  docker: Docker;
  lastingDocker: Docker;
  inspection: DockerInspection;
  probe?: Probe;
  notice?: NoticeSink;
  directory: string;
  seedStrategy?: SeedStrategy;
  confirmSeedCopy: boolean;
  context: DerivedContext;
};

/**
 * Workspaces.SeedVolumes: finds workspace sources and seeds the declared volumes.
 * @returns The volumes seeded.
 * @error Those of Stacks.Derive, Compose and Volumes.Seed pass through.
 */
export const SeedWorkspaceVolumes = operation({ name: 'Workspaces.SeedVolumes', process });

// Volumes ace.yaml seeds from another workspace, copied before Compose first creates them
// empty. A workspace named as a source that does not exist leaves its volumes empty.
async function process(input: SeedWorkspaceVolumesInput): Promise<SeededVolume[]> {
  const { context } = input;
  const { compose, docker, lastingDocker, notice = ignored } = input;
  const { directory, seedStrategy, confirmSeedCopy } = input;

  const names = seedSources(context);

  if (!names.size) {
    return [];
  }

  const { model } = await Prepare.execute({ compose, context, saveVariant: false });
  const sources: Record<string, string> = {};

  for (const name of names) {
    const source = await derivedIfExists(input, {
      directory,
      workspace: name,
      variant: undefined,
    });

    if (source) {
      sources[name] = source.composeProject;
    }
  }

  return Seed.execute({
    docker,
    restartDocker: lastingDocker,
    notice,
    composeProject: context.composeProject,
    workspaceName: context.workspaceName,
    manifest: context.manifest,
    checkout: await canonical(context.projectRoot),
    model,
    sources,
    strategy: seedStrategy,
    confirmCopy: confirmSeedCopy,
  });
}

// The other workspaces the volumes are seeded from.
function seedSources(context: DerivedContext): Set<string> {
  const names = new Set<string>();

  for (const { seed } of Object.values(context.manifest.resources.volumes)) {
    if (seed && seed !== context.workspaceName) {
      names.add(seed);
    }
  }

  return names;
}
