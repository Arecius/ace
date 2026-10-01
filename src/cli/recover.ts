import { fail, type OperationResult } from '@/core/operation.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createRecover } from '@/workspaces/operations/recover.ts';
import type { Installation } from '@/workspaces/schemas.ts';
import type { Arguments } from './arguments.ts';

// `ace recover --workspace <name> [--resume | --rollback] [--allow-destructive]`: the workspace
// is always named explicitly, which is also the renewed intent destructive task replay needs.
export async function runRecover({
  input,
  installation,
  state,
  trace,
  runner,
  signal,
  resume,
  rollback,
  allowDestructive,
}: {
  input: Arguments;
  installation: Installation;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  resume: boolean;
  rollback: boolean;
  allowDestructive: boolean;
}): Promise<OperationResult<unknown>> {
  const [, ...extra] = input.command;

  if (!input.workspace || extra.length || (resume && rollback)) {
    return fail('arguments_invalid');
  }

  const loaded = await loadProject(installation.primaryManifest);

  if (!loaded.success) {
    return loaded;
  }

  return createRecover({ state, trace, runner, signal }).execute({
    installation,
    project: loaded.data,
    name: input.workspace,
    resume,
    rollback,
    allowDestructive,
  });
}
