import { fail, type OperationResult } from '@/core/operation.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createRemove } from '@/workspaces/operations/remove.ts';
import type { Installation } from '@/workspaces/schemas.ts';
import type { Arguments } from './arguments.ts';

// parseArgs stores these boolean flags under their raw kebab-case keys.
type RemoveArguments = Arguments & { 'delete-data'?: boolean; 'discard-source'?: boolean };

// --yes acknowledges the removal; otherwise only an interactive terminal can confirm it.
function confirmed(input: Arguments, installation: Installation, name: string): boolean {
  if (input.yes) {
    return true;
  }

  try {
    if (input.json || !Deno.stdin.isTerminal()) {
      return false;
    }

    const prompt = `Remove workspace ${name} of installation ${installation.id}? [y/N]: `;
    Deno.stderr.writeSync(new TextEncoder().encode(prompt));

    const buffer = new Uint8Array(32);
    const read = Deno.stdin.readSync(buffer);

    const answer = new TextDecoder()
      .decode(buffer.subarray(0, read ?? 0))
      .trim()
      .toLowerCase();

    return answer === 'y' || answer === 'yes';
  } catch {
    return false;
  }
}

export async function removeWorkspace({
  input,
  installation,
  state,
  trace,
  runner,
  signal,
}: {
  input: RemoveArguments;
  installation: Installation;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
}): Promise<OperationResult<unknown>> {
  const [, , name, ...extra] = input.command;

  // Removal never infers its target: the name is a required positional, as for create.
  if (!name || extra.length || input.workspace) {
    return fail('arguments_invalid');
  }

  if (!confirmed(input, installation, name)) {
    return fail('confirmation_required');
  }

  const loaded = await loadProject(installation.primaryManifest);

  if (!loaded.success) {
    return loaded;
  }

  return createRemove({ state, trace, runner, signal }).execute({
    installation,
    project: loaded.data,
    name,
    deleteData: input['delete-data'] === true,
    discardSource: input['discard-source'] === true,
  });
}
