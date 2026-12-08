import { operation } from '@/core/operation.ts';
import { Setup } from '@/projects/operations/setup.ts';
import { UpCheck, variantChanged } from '@/stacks/operations/up.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { isRunning, unlessRunning, withNotes } from '@/workspaces/lib/upProgress.ts';
import type { AlreadyRunning, UpInput, UpNotes } from '@/workspaces/operations/up.ts';

// `restored`: the environment files already copied again into a workspace that lacked them.
type PrepareInput = UpInput & { context: DerivedContext; created: boolean; restored?: string[] };

/**
 * Workspaces.PrepareUp: checks for an already running stack and sets the project up.
 * @returns The setup notes or the already running stack.
 * @error Rejections from Stacks.UpCheck and Projects.Setup pass through.
 */
export const PrepareUp = operation({ name: 'Workspaces.PrepareUp', process });

// The running stack when there is nothing to do; otherwise sets the project up and gives the
// notes of that.
async function process(input: PrepareInput): Promise<UpNotes | (AlreadyRunning & UpNotes)> {
  const { compose, inspection, runner, signal } = input;
  const { services, build, context, created, restored = [] } = input;
  let checked: UpNotes = {};

  // A stack that is already running has nothing to set up or start: say so before touching
  // anything. --build still builds, and Compose then recreates what the new images changed;
  // another variant re-renders the stack, and Compose recreates what it changed.
  if (!created && !build && !variantChanged(context)) {
    checked = await unlessRunning(UpCheck.execute({ compose, inspection, context, services }));

    if (isRunning(checked)) {
      return restored.length
        ? { ...checked, setup: { cloned: [], environmentFiles: restored } }
        : checked;
    }
  }

  // Clone what is missing and copy the env files that do not exist yet, before Compose reads
  // them.
  const { cloned, environmentFiles } = await withNotes(
    checked,
    Setup.execute({ runner, signal, project: context.project }),
  );

  return { ...checked, setup: { cloned, environmentFiles: [...restored, ...environmentFiles] } };
}
