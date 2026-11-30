import { operation, Rejection } from '@/core/operation.ts';
import type { NoticeSink } from '@/core/notice.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import type { Compose } from '@/stacks/compose.ts';
import { Derive, type DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { Seed, type SeededVolume, type SeedStrategy } from '@/volumes/operations/seed.ts';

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
  const { compose, docker, lastingDocker, notice = () => {} } = input;
  const { directory, seedStrategy, confirmSeedCopy } = input;

  const names = new Set(
    Object.values(context.manifest.resources.volumes).flatMap((volume) =>
      volume.seed && volume.seed !== context.workspaceName ? [volume.seed] : [],
    ),
  );

  if (!names.size) {
    return [];
  }

  const { model } = await compose.prepare({ context, saveVariant: false });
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
    model,
    sources,
    strategy: seedStrategy,
    confirmCopy: confirmSeedCopy,
  });
}

async function derivedIfExists(
  { inspection, probe }: SeedWorkspaceVolumesInput,
  asked: Omit<Parameters<typeof Derive.execute>[0], 'inspection' | 'probe'>,
): Promise<DerivedContext | null> {
  try {
    return await Derive.execute({ inspection, probe, ...asked });
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'workspace_not_found')) {
      return null;
    }

    throw error;
  }
}
