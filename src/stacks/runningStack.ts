import { reject, Rejection } from '@/core/operation.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { oneShotServices, settledServices } from '@/stacks/lib/runningServices.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type RunningStackCheck = {
  context: DerivedContext;
  inspection: DockerInspection;
  model: ComposeModel;
  runtime: string[];
};

// The containers of the workspace's Compose project; null when Docker could not be asked.
export async function listOwned(
  inspection: DockerInspection,
  context: DerivedContext,
): Promise<Inspection[] | null> {
  try {
    return await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${context.composeProject}`,
    );
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

// Rejects with `stack_already_running` (`workspace`, `services`) when every service `up` would
// start already has what `up` would give it: a running container, or, for a one-shot service, a
// container that finished successfully. Reads Docker's state; nothing is written.
export async function refuseRunningStack(check: RunningStackCheck): Promise<void> {
  const { context, inspection, model, runtime } = check;

  const owned = await inspection.listByLabel(
    'container',
    `com.docker.compose.project=${context.composeProject}`,
  );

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
