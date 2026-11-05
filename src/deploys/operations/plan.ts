import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { type Check, inspect, type InspectInput } from '@/deploys/checks.ts';
import { tagPrefix } from '@/deploys/tags.ts';
import type { Git } from '@/infrastructure/git.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';

type DeployPlan = {
  environment: string;
  ref: string;
  commit: string | null;
  version: string | null;
  repository: string;
  command: string[] | null;
  environmentFiles: string[];
  // Names only: the values stay out of plan output, --json and trace events.
  environmentVariables: string[];
  timeoutSeconds: number | null;
  // Where `ace deploy` would put its one tag; the plan makes none.
  tagPrefix: string;
  tags: 'push' | 'local' | 'off';
  fetched: false;
  ready: boolean;
  checks: Check[];
  changes: string[];
};

// Runs the checks of `ace deploy` as of the last fetch: no fetch, no worktree, no script, no push.
export function createPlan({ git, trace }: { git: Git; trace: Trace }) {
  const { report } = trace;

  return operation<InspectInput, DeployPlan>(
    'Deploys.Plan',
    trace,
    async (input): Promise<OperationResult<DeployPlan>> => {
      const inspected = await inspect({ git, input, fetching: false });

      if (!inspected.success) {
        return inspected;
      }

      const {
        checks,
        changes,
        commit,
        version,
        repository,
        command,
        environmentFiles,
        timeoutSeconds,
      } = inspected.data;

      const errors = checks.flatMap(({ error }) => (error ? [error] : []));

      const plan: DeployPlan = {
        environment: input.environment,
        ref: input.ref,
        commit,
        version,
        repository,
        command,
        environmentFiles,
        environmentVariables: Object.keys(inspected.data.values).sort(),
        timeoutSeconds,
        tagPrefix: tagPrefix(input.environment),
        tags: Object.hasOwn(input.context.manifest.deploy, input.environment)
          ? input.context.manifest.deploy[input.environment].tags
          : 'push',
        fetched: false,
        ready: errors.length === 0,
        checks,
        changes,
      };

      if (errors.length) {
        report.plan = plan;

        return fail(...errors);
      }

      return succeed(plan);
    },
  );
}
