import { operation, Rejection, rejectWith } from '@/core/operation.ts';
import { tryCommand } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { Copy } from '@/volumes/operations/copy.ts';
import { Plan, type ImportPlan, type PlanInput } from '@/volumes/operations/plan.ts';

type ImportInput = PlanInput & {
  // False plans only (--dry-run).
  apply: boolean;
  // With `move`: the user saw the plan and said yes to deleting the old volumes.
  confirmed?: boolean;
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
 * @error `volume_move_confirmation_required`: asked to apply with `move` and no problem, and
 *   `confirmed` was not given; the plan goes in the field `volumes`.
 * @error Those of `Volumes.Plan`, and those of `Volumes.Copy` with what was done so far in the
 * field `volumes`.
 */
export const Import = operation({
  name: 'Volumes.Import',
  validate,

  process,
});

async function validate(input: ImportInput): Promise<ImportPlan> {
  const plan = await Plan.execute(input);

  if (input.apply && plan.problems.length) {
    throw new Rejection(plan.problems, { fields: { volumes: plan } });
  }

  if (input.apply && input.move && !input.confirmed) {
    rejectWith('volume_move_confirmation_required', { volumes: plan });
  }

  return plan;
}

async function process(
  input: ImportInput,
  plan: Awaited<ReturnType<typeof validate>>,
): Promise<ImportOutput> {
  const { docker, apply, composeProject, move } = input;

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
      await copy({ docker }, composeProject, { ...volume, source, image: volume.image }, result);

      result.copied.push(volume.target);

      if (move) {
        const removed = await tryCommand(docker, ['volume', 'rm', source]);

        const gone = removed !== null && processSucceeded(removed);

        (gone ? result.removed : result.notRemoved).push(source);
      }
    }
  }

  return { ...result, applied: true };
}

// A refused copy carries what the import had done until then.
async function copy(
  { docker }: Pick<ImportInput, 'docker'>,
  composeProject: string,
  input: { key: string; source: string; target: string; image: string },
  done: ImportOutput,
) {
  const { key, source, target, image } = input;

  try {
    await Copy.execute({ docker, composeProject, key, source, target, image });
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
