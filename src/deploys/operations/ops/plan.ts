import { operation, Rejection } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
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

/**
 * Ops.Plan: everything `ace ops` would check, with every refusal at once. It starts nothing.
 *
 * @returns What a run would start, and whether it would ask first.
 * @error `ops_environment_unknown`: the environment is not in ace.yaml.
 * @error `ops_task_unknown`: the environment declares no such task.
 * @error Every refusal of a run, in the order a run meets them, with the plan in the field `plan`:
 *   `ops_script_missing:<script>`, `ops_script_not_executable:<script>`,
 *   `ops_script_not_executable:<script>:not_regular`, `ops_environment_file_missing:<file>`,
 *   `ops_environment_file_malformed:<file>`, `ops_environment_file_unreadable:<file>`,
 *   `ops_environment_refused:<variable>`, `ops_environment_value_refused:<variable>`.
 */
export function createPlan({ trace }: { trace: Trace }) {
  return operation({
    name: 'Ops.Plan',
    trace,
    validate,
    process: (_input: PlanInput, plan) => plan,
  });

  async function validate(input: PlanInput): Promise<OpsPlan> {
    const { definition, folder, command, environmentFiles, values, refusals } =
      await inspectTask(input);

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
      throw new Rejection(refusals, { fields: { plan } });
    }

    return plan;
  }
}
