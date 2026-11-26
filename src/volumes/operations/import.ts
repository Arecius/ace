import { operation, Rejection, attempt } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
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
  // Sources of skipped volumes, kept under --move: this run did not copy or check them.
  keptSources: string[];
};

/**
 * Volumes.Import: copies the volumes of a Compose project that ran before Ace into the workspace's
 * own, one at a time; with `move`, each source is deleted once its copy checks out. Without
 * `apply` it only plans. Refuses before copying anything when a volume is in use, a target holds
 * data, an image is missing or disk is short.
 *
 * @returns The plan, and what was copied, skipped and removed.
 * @error `volume_in_use`, `volume_not_empty`, `volume_copy_image_missing`,
 * `disk_space_insufficient`, `volume_source_missing`: the plan's problems, when asked to apply;
 * the plan goes in the field `volumes`.
 * @error Those of `Volumes.Plan`, and those of `Volumes.Copy` with what was done so far in the
 * field `volumes`.
 */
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

  return operation({
    name: 'Volumes.Import',
    trace,
    validate,

    async process({ apply, composeProject, move }: ImportInput, plan): Promise<ImportOutput> {
      const result: ImportOutput = {
        ...plan,
        applied: false,
        copied: [],
        skipped: [],
        removed: [],
        notRemoved: [],
        keptSources: [],
      };

      if (!apply) {
        return result;
      }

      for (const volume of plan.volumes) {
        const { source } = volume;

        if (source && volume.image && volume.imported) {
          // This run neither copied nor checked it: its source stays, whatever --move says.
          result.skipped.push(volume.target);

          if (move) {
            result.keptSources.push(source);
          }
        } else if (source && volume.image) {
          await copy(composeProject, { ...volume, source, image: volume.image }, result);

          result.copied.push(volume.target);

          if (move) {
            const removed = await attempt(null, () => docker.command(['volume', 'rm', source]));

            const gone = removed.success && processSucceeded(removed.data);

            (gone ? result.removed : result.notRemoved).push(source);
          }
        }
      }

      return { ...result, applied: true };
    },
  });

  async function validate(input: ImportInput): Promise<ImportPlan> {
    const plan = await Plan.execute(input);

    if (input.apply && plan.problems.length) {
      throw new Rejection(plan.problems, { fields: { volumes: plan } });
    }

    return plan;
  }

  // A refused copy carries what the import had done until then.
  async function copy(
    composeProject: string,
    { key, source, target, image }: { key: string; source: string; target: string; image: string },
    done: ImportOutput,
  ) {
    try {
      await Copy.execute({ composeProject, key, source, target, image });
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      throw new Rejection(error.errors, {
        fields: { volumes: { ...done, applied: true } },
        details: error.details,
      });
    }
  }
}
