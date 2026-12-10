import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';
import type { OwnSnapshots } from '@/volumes/operations/release.ts';
import type { SeedVolume } from '@/volumes/queries/seedVolumes.ts';

// The snapshots that no upper outside `going` uses, by whose they are.
export async function unusedBases(
  { projectId, own }: { projectId: string; own: OwnSnapshots },
  listed: SeedVolume[],
  going: Set<string>,
): Promise<{ own: SeedVolume[]; gone: SeedVolume[] }> {
  const used = new Set(
    listed
      .filter((volume) => volume.role === 'upper' && !going.has(volume.name))
      .map((volume) => volume.base),
  );

  const bases: SeedVolume[] = [];

  for (const volume of listed.filter(({ role }) => role === 'base')) {
    const { workspacePart } = await FetchComposeNameMatch.execute({
      project: projectId,
      stack: volume.stack,
    });

    if (workspacePart !== null && !used.has(volume.name)) {
      bases.push(volume);
    }
  }

  if (!bases.length) {
    return { own: [], gone: [] };
  }

  const owners = await own(bases);

  return {
    own: bases.filter(({ name }) => owners.own.has(name)),
    gone: bases.filter(({ name }) => owners.gone.has(name)),
  };
}
