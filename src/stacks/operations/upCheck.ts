import { Prepare } from '@/stacks/operations/prepare.ts';
import { operation } from '@/core/operation.ts';
import type { Compose, DockerInspection } from '@/docker/docker.ts';
import { selectRoots } from '@/stacks/lib/upPlanning.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { refuseOnlyRunning, refuseRunningStack } from '@/stacks/lib/runningStack.ts';
import { listOwned } from '@/stacks/queries/listOwned.ts';
import { ownedContainers } from '@/stacks/queries/ownedContainers.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type UpCheckInput = {
  compose: Compose;
  inspection: DockerInspection;
  context: DerivedContext;
  services: string[];
};

type UpCheckOutput = { childExitCode?: number | null };

/**
 * Stacks.UpCheck: whether `ace up` would find nothing to do, asked before it sets anything up.
 * Anything that keeps the question from being answered (a Compose file that needs a missing env
 * file, Docker not answering) is left for `ace up` itself to report.
 *
 * @returns The exit code of a Compose that refused to render the stack, as `childExitCode`, when
 *   that kept the question from being answered; nothing otherwise.
 * @error `stack_already_running` (`workspace`, `services`): every service `up` would start is
 *   already running, or finished successfully when it is a one-shot.
 */
export const UpCheck = operation({
  name: 'Stacks.UpCheck',
  validate,
  process,
});

async function validate(input: UpCheckInput): Promise<UpCheckOutput> {
  const { inspection, context } = input;

  // Nothing of this workspace exists yet: there is nothing to find running, and Compose must
  // not read the project's files before `ace up` has set them up.
  const owned = await listOwned(inspection, context);

  if (!owned || owned.length === 0) {
    return {};
  }

  const fields = await refuseOnlyRunning(() => findRunning(input));

  return 'childExitCode' in fields ? { childExitCode: fields.childExitCode as number | null } : {};
}

function process(_input: UpCheckInput, unanswered: UpCheckOutput): UpCheckOutput {
  return unanswered;
}

// Refuses when every service `up` would start is already settled.
async function findRunning(input: UpCheckInput): Promise<void> {
  const { compose, inspection, context, services } = input;
  const { model } = await Prepare.execute({ compose, context });
  const { runtime } = plan(context.manifest, model, selectRoots(context, services));

  refuseRunningStack(await ownedContainers(inspection, context), { context, model, runtime });
}
