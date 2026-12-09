import { relative } from '@std/path';
import { operation, Rejection, rejectionError } from '@/core/operation.ts';
import { commandOf, type Recorder, sourceFolder } from '@/deploys/lib/checks.ts';
import { checkoutOf } from '@/deploys/queries/checkoutOf.ts';
import { readEnvironment } from '@/deploys/queries/readEnvironment.ts';
import { CheckCommit, type Inspection } from '@/deploys/operations/checkCommit.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

export type InspectInput = {
  git: Git;
  context: ResolveOutput;
  environment: string;
  ref: string;
  forwarded: string[];
};

export type ValidateInput = InspectInput & {
  // `ace deploy` fetches and stops at the first failure; the plan does neither.
  fetching: boolean;
};

/**
 * Deploys.Validate: runs the checks `ace deploy` and `ace plan deploy` both make, in the same
 * order. With `fetching` (`ace deploy`) it fetches origin and stops at the first failed check,
 * which it raises as it is; without (the plan) it carries on and gives every check, failed ones
 * included, for the caller to report.
 *
 * @returns What the checks found: each check with its identifier, the commit and version, the
 *   command, the folder and the environment variables to pass on.
 * @error With `fetching`, the first check that failed, with the tool's own words or the files in
 *   the way: `deploy_environment_unknown`, `deploy_repository_missing`, `deploy_tree_dirty`,
 *   `deploy_fetch_failed`, `deploy_ref_invalid`, `deploy_ref_unresolved`, `deploy_ref_ambiguous`,
 *   `deploy_branch_differs`, `deploy_tag_differs`, `deploy_commit_unpublished`,
 *   `deploy_folder_missing` (`folder`), `deploy_script_missing` (`script`),
 *   `deploy_script_not_executable` (`script`), `deploy_environment_file_missing` (`file`),
 *   `deploy_environment_file_malformed` (`file`), `deploy_environment_file_unreadable` (`file`),
 *   `deploy_environment_refused` (`variable`), `deploy_environment_value_refused` (`variable`).
 * @error What Git refuses passes through.
 */
export const Validate = operation({
  name: 'Deploys.Validate',
  validate,
  process,
});

async function validate({ fetching, ...input }: ValidateInput): Promise<Inspection> {
  const inspection = await inspect({ input, fetching });

  if (fetching && inspection.refusal) {
    throw inspection.refusal;
  }

  return inspection;
}

function process(_input: ValidateInput, inspection: Inspection): Inspection {
  return inspection;
}

// Runs the checks and gives what they found: each check with its identifier, and the first one
// that failed as `refusal`. It rejects only when Git cannot answer, with Git's own identifier.
async function inspect(options: {
  input: InspectInput;
  // `ace deploy` fetches and stops at the first failure; the plan does neither.
  fetching: boolean;
}): Promise<Inspection> {
  const { input, fetching } = options;

  const { git, context, environment, ref, forwarded } = input;

  const definition = Object.hasOwn(context.manifest.deploy, environment)
    ? context.manifest.deploy[environment]
    : undefined;

  const folder = sourceFolder(context, definition);

  const inspection: Inspection = {
    checks: [],
    changes: [],
    commit: null,
    version: null,
    command: definition ? commandOf(definition, forwarded) : null,
    repository: folder,
    folder: '',
    timeoutSeconds: definition?.timeoutSeconds ?? null,
    environmentFiles: definition?.environmentFiles ?? [],
    values: {},
    refusal: null,
  };

  const record: Recorder = recordCheck.bind(null, inspection);
  const stopped = isStopped.bind(null, fetching, inspection);

  record('environment is declared', definition ? null : 'deploy_environment_unknown');

  if (stopped()) {
    return inspection;
  }

  const root = await checkoutOf(git, folder, Boolean(definition?.repository));

  if (root === null) {
    record('folder is a Git checkout', 'deploy_repository_missing');
  } else {
    inspection.repository = root;
    inspection.folder = relative(root, folder);

    await CheckCommit.execute({
      git,
      root,
      ref,
      definition,
      inspection,
      record,
      fetching,
      stopped,
    });
  }

  if (stopped()) {
    return inspection;
  }

  inspection.values = await readEnvironment(folder, inspection.environmentFiles, record);

  return inspection;
}

function recordCheck(
  inspection: Inspection,
  name: string,
  given: Parameters<Recorder>[1],
  refusal?: Rejection,
): void {
  const error = given === null ? null : rejectionError(given);
  inspection.checks.push({ name, error });

  if (error) {
    Object.assign(inspection, { refusal: inspection.refusal ?? refusal ?? new Rejection([error]) });
  }
}

function isStopped(fetching: boolean, inspection: Inspection): boolean {
  return fetching && inspection.refusal !== null;
}
