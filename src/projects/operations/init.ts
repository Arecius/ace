import { operation, reject } from '@/core/operation.ts';
import { fileFailure, type InitPlan, PlanInit, type PlanInitInput } from './planInit.ts';

/**
 * Projects.Init: writes the ace.yaml of `Projects.Init.Plan` in the folder. It never touches the
 * Compose file: the edits it needs are returned for the user to make.
 *
 * @returns Where ace.yaml was written, its text, the project id, the Compose edits, the volumes
 *   with whether each is seeded, and the notes.
 * @error `manifest_exists`: the folder already has an ace.yaml, also one made while this ran.
 * @error `permission_required`: the folder cannot be read or written.
 * @error `setup_file_failed`: the system refused to write the file in any other way.
 * @error Those of `Projects.Init.Plan` pass through.
 */
export const Init = operation({
  name: 'Projects.Init',
  validate,

  process,
});

function validate(input: PlanInitInput): Promise<InitPlan> {
  return PlanInit.execute(input);
}

async function process(
  _input: PlanInitInput,
  plan: Awaited<ReturnType<typeof validate>>,
): Promise<InitPlan> {
  try {
    await Deno.writeTextFile(plan.manifestPath, plan.manifest, { createNew: true });
  } catch (error) {
    if (error instanceof Deno.errors.AlreadyExists) {
      return reject('manifest_exists');
    }

    return reject(fileFailure(error));
  }

  return plan;
}
