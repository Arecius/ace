import { Rejection } from '@/core/operation.ts';
import { createComposeCommands } from '@/infrastructure/compose.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Prepare } from '@/stacks/operations/prepare.ts';

type ComposeDependencies = { runner: ProcessRunner; signal: AbortSignal };

type PrepareRequest = {
  context: DerivedContext;
  // False for a look at the model that goes before the stack is brought up, which must not
  // leave a variant that was never started.
  saveVariant?: boolean;
};

// Compose for the stack of one workspace: `prepare` builds the invocation from the derived
// context, and `command` runs Compose with it.
export function createCompose(dependencies: ComposeDependencies) {
  const { command, normalize } = createComposeCommands(dependencies);

  return {
    prepare: (request: PrepareRequest) => Prepare.execute({ normalize, ...request }),
    command,
  };
}

export type Compose = ReturnType<typeof createCompose>;

// The outcome of a Compose call whose refusal the caller lives with; null when Compose could not
// be run at all (the call raised a rejection).
export async function tryCompose(
  compose: Pick<Compose, 'command'>,
  request: Parameters<Compose['command']>[0],
): Promise<ProcessOutcome | null> {
  try {
    return await compose.command(request);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}
