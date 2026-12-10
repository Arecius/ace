import { FetchComposeDownCommand } from '@/docker/operations/fetchComposeDownCommand.ts';
import { Rejection } from '@/core/operation.ts';
import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';
import { refusalOr } from '@/diagnostics/lib/refusalOr.ts';
import { ownerOfStack, type Owners } from '@/diagnostics/lib/stacks.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import { ListVolumesByLabel } from '@/docker/operations/listVolumesByLabel.ts';

type Project = NonNullable<DoctorOutput['project']>;

// The stacks that are this checkout's leftovers, with what `down` leaves of each.
export async function leftoverStacks(
  inspection: DockerInspection,
  owners: Owners,
): Promise<Project['orphans']> {
  const orphans: Project['orphans'] = [];

  for (const [composeProject, ranFrom] of [...owners.directories].sort()) {
    if ((await ownerOfStack(composeProject, owners)) === 'leftover') {
      // `down` leaves a stack's volumes; they are listed by the same Compose project label.
      const owned = await refusalOr(
        ListVolumesByLabel.execute({
          inspection,
          label: 'com.docker.compose.project',
          value: composeProject,
        }),
      );

      const volumes = (owned instanceof Rejection ? [] : owned).flatMap((volume) =>
        volume.Name ? [volume.Name] : [],
      );

      orphans.push({
        composeProject,
        containers: ranFrom.length,
        command: await FetchComposeDownCommand.execute({ project: composeProject }),
        volumes,
        deleteDataCommand: volumes.length ? `docker volume rm ${volumes.join(' ')}` : null,
      });
    }
  }

  return orphans;
}
