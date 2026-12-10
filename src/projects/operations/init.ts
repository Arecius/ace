import { operation, reject } from '@/core/operation.ts';
import { fileFailure, type InitPlan } from './planInit.ts';

export type InitInput = { plan: InitPlan };

/**
 * Projects.Init: writes the ace.yaml of a `Projects.Init.Plan` in its folder. It never touches the
 * Compose file: the edits it needs are in the plan for the user to make. It takes the plan made
 * so that whatever its caller reads for it is read before anything is written.
 *
 * @returns The plan it wrote: where ace.yaml is, its text, the project id, the Compose edits, the
 *   volumes with whether each is seeded, and the notes.
 * @error `manifest_exists`: the folder already has an ace.yaml, also one made while this ran.
 * @error `permission_required`: the folder cannot be written.
 * @error `setup_file_failed`: the system refused to write the file in any other way.
 */
export const Init = operation({
  name: 'Projects.Init',

  process,
});

async function process({ plan }: InitInput): Promise<InitPlan> {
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
