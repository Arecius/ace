import { operation } from '@/core/operation.ts';
import { PlanSetup, type SetupPlan } from '@/projects/operations/planSetup.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Plan } from '@/stacks/operations/plan.ts';

type PlanUpInput = {
  compose: Compose;
  context: DerivedContext;
  services: string[];
};

type PlanUpOutput = Awaited<ReturnType<typeof Plan.execute>> & { setup: SetupPlan };

/**
 * Stacks.PlanUp: everything `ace up` would do for the derived workspace, without doing it: what it
 * would start (`Stacks.Plan`), and what it would clone and copy before Compose reads the files
 * (`Projects.Setup.Plan`). The refusals of both pass through, the first one's before the second
 * runs.
 *
 * @returns The plan of the stack with the plan of the setup as `setup`.
 */
export const PlanUp = operation({
  name: 'Stacks.PlanUp',
  process,
});

async function process({ compose, context, services }: PlanUpInput): Promise<PlanUpOutput> {
  const planned = await Plan.execute({ compose, context, services });
  const setup = await PlanSetup.execute({ project: context.project });

  return { ...planned, setup };
}
