import { operation, reject } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
import { fileFailure, type InitPlan, PlanInit } from './planInit.ts';

type InitInput = {
  git: Git;
  // Where the command was run: the folder ace.yaml goes in.
  directory: string;
};

/**
 * Projects.Init: writes the ace.yaml of `Projects.Init.Plan` in the folder. It never touches the
 * Compose file: the edits it needs are returned for the user to make.
 *
 * @returns Where ace.yaml was written, its text, the project id, the Compose edits and the notes.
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

function validate({ git, directory }: InitInput): Promise<InitPlan> {
  return PlanInit.execute({ git, directory });
}

async function process(
  _input: InitInput,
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
