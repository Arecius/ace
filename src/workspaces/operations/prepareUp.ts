import { operation, Rejection } from '@/core/operation.ts';
import { Setup } from '@/projects/operations/setup.ts';
import { UpCheck, variantChanged } from '@/stacks/operations/up.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { AlreadyRunning, UpInput, UpNotes } from '@/workspaces/operations/up.ts';

type PrepareInput = UpInput & { context: DerivedContext; created: boolean };

/**
 * Workspaces.PrepareUp: checks for an already running stack and sets the project up.
 * @returns The setup notes or the already running stack.
 * @error Rejections from Stacks.UpCheck and Projects.Setup pass through.
 */
export const PrepareUp = operation({ name: 'Workspaces.PrepareUp', process });

// The running stack when there is nothing to do; otherwise sets the project up and gives the
// notes of that.
async function process({
  compose,
  inspection,
  runner,
  signal,
  services,
  build,
  context,
  created,
}: PrepareInput): Promise<UpNotes | (AlreadyRunning & UpNotes)> {
  let checked: UpNotes = {};

  // A stack that is already running has nothing to set up or start: say so before touching
  // anything. --build still builds, and Compose then recreates what the new images changed;
  // another variant re-renders the stack, and Compose recreates what it changed.
  if (!created && !build && !variantChanged(context)) {
    checked = await unlessRunning(() =>
      UpCheck.execute({ compose, inspection, context, services }),
    );

    if (isRunning(checked)) {
      return checked;
    }
  }

  // Clone what is missing and copy the env files that do not exist yet, before Compose reads
  // them.
  const { cloned, environmentFiles } = await withNotes(checked, () =>
    Setup.execute({ runner, signal, project: context.project }),
  );

  return { ...checked, setup: { cloned, environmentFiles } };
}

function isRunning(reached: UpNotes | AlreadyRunning): reached is AlreadyRunning & UpNotes {
  return 'alreadyRunning' in reached;
}

// What `run` gives; a refusal of it goes on with the notes of what was done before its own fields.
async function withNotes<T>(notes: UpNotes, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    throw new Rejection(error.errors, {
      fields: { ...notes, ...error.fields },
      details: error.details,
    });
  }
}

// What `run` gives, or the running stack when its only refusal is that there is nothing to start,
// with the fields of that refusal.
async function unlessRunning<T>(run: () => Promise<T>): Promise<T | (AlreadyRunning & UpNotes)> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    const [refusal] = error.errors;

    if (error.errors.length !== 1 || refusal.id !== 'stack_already_running') {
      throw error;
    }

    return {
      alreadyRunning: true,
      workspace: String(refusal.workspace),
      services: String(refusal.services).split(','),
      ...error.fields,
    };
  }
}
