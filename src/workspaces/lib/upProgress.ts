import { Rejection } from '@/core/operation.ts';
import type { AlreadyRunning, UpNotes } from '@/workspaces/operations/up.ts';

export function isRunning(reached: UpNotes | AlreadyRunning): reached is AlreadyRunning & UpNotes {
  return 'alreadyRunning' in reached;
}

// What `work` gives; a refusal of it goes on with the notes of what was done before its own fields.
export async function withNotes<T>(notes: UpNotes, work: Promise<T>): Promise<T> {
  try {
    return await work;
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

// What `work` gives, or the running stack when its only refusal is that there is nothing to start,
// with the fields of that refusal.
export async function unlessRunning<T>(work: Promise<T>): Promise<T | (AlreadyRunning & UpNotes)> {
  try {
    return await work;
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
