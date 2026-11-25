import { fail, succeed } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { createCopy } from '@/volumes/operations/copy.ts';
import { createPlan, type ImportPlan, type PlanInput } from '@/volumes/operations/plan.ts';

type ImportInput = PlanInput & {
  // False plans only (--dry-run, or the listing shown before --move asks).
  apply: boolean;
};

export type ImportOutput = ImportPlan & {
  applied: boolean;
  copied: string[];
  // Targets an earlier import had already copied, left as they are.
  skipped: string[];
  // Sources deleted after their copy checked out (--move).
  removed: string[];
  // Sources Docker refused to delete (--move); their copies are in place.
  notRemoved: string[];
};

// Copies the volumes of a Compose project that ran before Ace into the workspace's own, one at a
// time; with `move`, each source is deleted once its copy checks out. Refuses before copying
// anything when a volume is in use, a target holds data, an image is missing or disk is short.
export function createImport({
  docker,
  inspection,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  trace: Trace;
}) {
  const Plan = createPlan({ docker, inspection, trace });
  const Copy = createCopy({ docker, trace });

  const { report } = trace;

  return operation<ImportInput, ImportOutput>('Volumes.Import', trace, async (input) => {
    const planned = await Plan.execute(input);

    if (!planned.success) {
      return planned;
    }

    const plan = planned.data;

    const result = {
      ...plan,
      applied: false,
      copied: [] as string[],
      skipped: [] as string[],
      removed: [] as string[],
      notRemoved: [] as string[],
    };

    if (!input.apply) {
      return succeed(result);
    }

    if (plan.problems.length) {
      report.volumes = plan;

      return fail(...plan.problems);
    }

    for (const volume of plan.volumes) {
      if (volume.source && volume.image && volume.imported) {
        result.skipped.push(volume.target);
      } else if (volume.source && volume.image) {
        const copied = await Copy.execute({
          composeProject: input.composeProject,
          key: volume.key,
          source: volume.source,
          target: volume.target,
          image: volume.image,
        });

        if (!copied.success) {
          report.volumes = { ...result, applied: true };

          return copied;
        }

        result.copied.push(volume.target);
      }

      if (input.move && volume.source && volume.image) {
        const removed = await docker.command(['volume', 'rm', volume.source]);
        const gone = removed.success && processSucceeded(removed.data);

        (gone ? result.removed : result.notRemoved).push(volume.source);
      }
    }

    return succeed({ ...result, applied: true });
  });
}
