import { attempt, succeed } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { planTask } from '@/tasks/plan.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type PlanInput = {
  context: DerivedContext;
  task: string;
  forwarded: string[];
};

export function createPlan({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation('Tasks.Plan', trace, async ({ context, task, forwarded }: PlanInput) => {
    const prepared = await attempt(trace, () => compose.prepare({ context }));

    if (!prepared.success) {
      return prepared;
    }

    const planned = planTask(context.manifest, prepared.data.model, task, forwarded);

    return planned.success ? succeed(planned.data) : planned;
  });
}
