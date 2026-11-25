import { legacyIdentifier, operation, Rejection } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { type Check, inspect, type InspectInput } from '@/deploys/checks.ts';
import { tagPrefix } from '@/deploys/tags.ts';
import type { Git } from '@/infrastructure/git.ts';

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
  // Each check with its error as the command line reads it.
  checks: (Omit<Check, 'error'> & { error: string | null })[];
  changes: string[];
};

/**
 * Deploys.Plan: runs the checks of `ace deploy` as of the last fetch: no fetch, no worktree, no
 * script, no push.
 *
 * @returns What a deploy would run and from which commit, with every check and its outcome.
 * @error Every check that failed, in the order of the checks, with the plan in the field `plan`:
 *   `deploy_environment_unknown`, `deploy_repository_missing`, `deploy_tree_dirty`,
 *   `deploy_ref_invalid`, `deploy_ref_unresolved`, `deploy_ref_ambiguous`, `deploy_branch_differs`,
 *   `deploy_commit_unpublished`, `deploy_folder_missing:<folder>`, `deploy_script_missing:<script>`,
 *   `deploy_script_not_executable:<script>`, `deploy_environment_file_missing:<file>`,
 *   `deploy_environment_file_malformed:<file>`, `deploy_environment_file_unreadable:<file>`,
 *   `deploy_environment_refused:<variable>`, `deploy_environment_value_refused:<variable>`.
 * @error What Git refuses passes through.
 */
export function createPlan({ git, trace }: { git: Git; trace: Trace }) {
  return operation({
    name: 'Deploys.Plan',
    trace,
    validate,
    process: (_input: InspectInput, plan) => plan,
  });

  async function validate(input: InspectInput): Promise<DeployPlan> {
    const inspection = await inspect({ git, input, fetching: false });

    const {
      checks,
      changes,
      commit,
      version,
      repository,
      command,
      environmentFiles,
      timeoutSeconds,
    } = inspection;

    const errors = checks.flatMap(({ error }) => (error ? [error] : []));

    const plan: DeployPlan = {
      environment: input.environment,
      ref: input.ref,
      commit,
      version,
      repository,
      command,
      environmentFiles,
      environmentVariables: Object.keys(inspection.values).sort(),
      timeoutSeconds,
      tagPrefix: tagPrefix(input.environment),
      tags: Object.hasOwn(input.context.manifest.deploy, input.environment)
        ? input.context.manifest.deploy[input.environment].tags
        : 'push',
      fetched: false,
      ready: errors.length === 0,
      checks: checks.map((check) => ({
        ...check,
        error: check.error && legacyIdentifier(check.error),
      })),
      changes,
    };

    if (errors.length) {
      throw new Rejection(errors, { fields: { plan } });
    }

    return plan;
  }
}
