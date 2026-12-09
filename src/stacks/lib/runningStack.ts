import { reject, Rejection } from '@/core/operation.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { Inspection } from '@/infrastructure/docker.ts';
import { oneShotServices, settledServices } from '@/stacks/lib/runningServices.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type RunningStackCheck = {
  context: DerivedContext;
  model: ComposeModel;
  runtime: string[];
};

// Rejects with `stack_already_running` (`workspace`, `services`) when every service `up` would
// start already has what `up` would give it among `owned`, the containers of the workspace's
// Compose project: a running container, or, for a one-shot service, a container that finished
// successfully.
export function refuseRunningStack(owned: Inspection[], check: RunningStackCheck): void {
  const { context, model, runtime } = check;
  const settled = settledServices(owned, runtime, oneShotServices(model));

  if (settled.length === runtime.length) {
    reject({
      id: 'stack_already_running',
      workspace: context.workspaceName,
      services: runtime.join(','),
    });
  }
}

// Runs a check and passes on only the refusal that says the stack runs. Any other refusal means
// the question could not be answered, and is left for what comes next to report: its fields are
// what this gives.
export async function refuseOnlyRunning(
  check: () => Promise<void>,
): Promise<Record<string, unknown>> {
  try {
    await check();

    return {};
  } catch (error) {
    if (!(error instanceof Rejection) || error.errors[0].id === 'stack_already_running') {
      throw error;
    }

    return error.fields;
  }
}
