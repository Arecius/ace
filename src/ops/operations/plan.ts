import { fail, succeed } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { inspectTask, summaryOf, type TaskInput } from '@/ops/checks.ts';

type PlanInput = TaskInput & { yes: boolean };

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
      asks: !definition.readOnly && !input.yes,
      ready: refusals.length === 0,
    };

    if (refusals.length) {
      report.plan = plan;

      return fail(...refusals);
    }

    return succeed(plan);
  });
}
