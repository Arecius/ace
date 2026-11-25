import { fail, succeed } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { inspectTask, summaryOf, type TaskInput } from '@/deploys/lib/ops-checks.ts';

// `canAsk`: this invocation has a terminal to put the question on.
type PlanInput = TaskInput & { yes: boolean; canAsk: boolean };

type OpsPlan = {
  environment: string;
  task: string;
  script: string | null;
  command: string[];
  summary: string | null;
  readOnly: boolean;
  environmentFiles: string[];
  // Names only: the values stay out of plan output, --json and trace events.
  environmentVariables: string[];
  timeoutSeconds: number;
  // Whether a run would stop at the confirmation question.
  asks: boolean;
  // The refusal of a run that needs the question and has nowhere to ask it. A plan still succeeds.
  wouldRefuse: 'ops_confirmation_required' | null;
  ready: boolean;
};

// Everything `ace ops` would check, with every refusal at once. It starts nothing.
export function createPlan({ trace }: { trace: Trace }) {
  const { report } = trace;

  return operation<PlanInput, OpsPlan>('Ops.Plan', trace, async (input) => {
    const inspected = await inspectTask(input);

    if (!inspected.success) {
      return inspected;
    }

    const { definition, folder, command, environmentFiles, values, refusals } = inspected.data;

    const confirms = !definition.readOnly && !input.yes;
    const unconfirmable = confirms && !input.canAsk;

    const plan: OpsPlan = {
      environment: input.environment,
      task: input.task,
      script: definition.script ?? null,
      command,
      summary: await summaryOf(folder, definition),
      readOnly: definition.readOnly,
      environmentFiles,
      environmentVariables: Object.keys(values).sort(),
      timeoutSeconds: definition.timeoutSeconds,
      asks: confirms && input.canAsk,
      wouldRefuse: unconfirmable ? 'ops_confirmation_required' : null,
      ready: refusals.length === 0 && !unconfirmable,
    };

    if (refusals.length) {
      report.plan = plan;

      return fail(...refusals);
    }

    return succeed(plan);
  });
}
