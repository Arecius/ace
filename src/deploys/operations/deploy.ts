import { join } from '@std/path';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import { PrepareWorktree } from '@/deploys/operations/prepareWorktree.ts';
import { type Cleanup, RemoveFolder } from '@/deploys/operations/removeFolder.ts';
import { type DeployOutput, type Prepared, RunScript } from '@/deploys/operations/runScript.ts';
import { type InspectInput, Validate } from '@/deploys/operations/validate.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';

export type DeployInput = InspectInput & {
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupGit: Git;
  // Built on a signal of its own: the tag is still pushed after the deploy was cancelled.
  tagGit: Git;
  runner: ProcessRunner;
  signal: AbortSignal;
  now: () => Date;
  // A line for the person at the terminal; nothing with --json.
  notice: NoticeSink;
};

/**
 * Deploys.Run: runs an environment's deploy script from a temporary worktree of the commit the ref
 * means, then records the outcome as a tag and removes the worktree.
 *
 * @returns The environment, the ref, its commit and version, the script's result and exit code,
 *   the tag that records it (null with `tags: off`), and under `cleanup` what removing the
 *   temporary folder left.
 * @error `deploy_environment_unknown`: the environment is not in ace.yaml.
 * @error `deploy_repository_missing`: the folder to deploy from is no Git checkout.
 * @error `deploy_tree_dirty`: the working tree has changes; they go in the details.
 * @error `deploy_fetch_failed`: origin could not be fetched or its tags read.
 * @error `deploy_ref_invalid`, `deploy_ref_unresolved`, `deploy_ref_ambiguous`: the ref names no
 *   single commit.
 * @error `deploy_branch_differs`: the local branch is not what origin has.
 * @error `deploy_tag_differs`: the tag points elsewhere on origin.
 * @error `deploy_commit_unpublished`: no branch or tag of origin reaches the commit.
 * @error `deploy_folder_missing` (`folder`), `deploy_script_missing` (`script`),
 *   `deploy_script_not_executable` (`script`): the commit does not hold what the deploy runs.
 * @error `deploy_environment_file_missing` (`file`), `deploy_environment_file_malformed` (`file`),
 *   `deploy_environment_file_unreadable` (`file`): an environment file cannot be used.
 * @error `deploy_environment_refused`, `deploy_environment_value_refused` (`variable`): a
 *   variable cannot be passed on to the script.
 * @error `deploy_temp_unavailable`: no temporary folder could be made or written.
 * @error Those of `Deploys.PrepareWorktree` (`deploy_temp_not_executable`, `deploy_worktree_failed`),
 *   `Deploys.RunScript` (`deploy_failed`, `operation_cancelled`, `operation_timeout`) and
 *   `Deploys.RecordTag` (`deploy_tag_push_failed`, `deploy_tag_failed`, added to the script's own
 *   failure when there is one).
 * @error `cleanup_incomplete`: the temporary folder could not be removed; added to whatever else
 *   was refused, with the fields `cleanupComplete`, `worktree` and `cleanupRemaining`.
 * @error A refusal once the script ran carries the fields `childExitCode` and `deploy` (what a
 *   success returns), then `tagPush` or `tagLocal` when the tag could not be recorded, then
 *   `cleanupRemaining` and `cleanupHelperComplete` as the removal of the folder left them.
 * @error What Git or the process runner refuses passes through.
 */
export const Deploy = operation({
  name: 'Deploys.Run',
  validate,

  async process(
    input: DeployInput,
    prepared: Prepared,
  ): Promise<DeployOutput & { cleanup: Cleanup }> {
    const { repository, commit, command } = prepared;
    const { git, runner, signal } = input;
    const folder = await makeFolder();
    const worktree = join(folder, currentTrace().invocationId);
    let output: DeployOutput;

    try {
      await PrepareWorktree.execute({
        git,
        runner,
        signal,
        repository,
        commit,
        command,
        folder,
        worktree,
      });

      output = await RunScript.execute({ ...input, prepared, worktree });
    } catch (error) {
      return removeThenFail(input, { repository, folder, worktree }, error);
    }

    try {
      const cleanup = await removeFolder(input, { repository, folder, worktree });

      return { ...output, cleanup };
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      // What the deploy did goes first in the fields, as it came first.
      const done = { childExitCode: output.exitCode, deploy: output };

      throw new Rejection(error.errors, { fields: { ...done, ...error.fields } });
    }
  },
});

// Every check of the deploy, stopping at the first that fails.
async function validate(input: DeployInput): Promise<Prepared> {
  const inspection = await Validate.execute({ ...input, fetching: true });
  const { commit, version, command } = inspection;

  if (!commit || !version || !command) {
    throw new Error('Deploys.Run: the validation returned no commit, version or command');
  }

  return { ...inspection, commit, version, command };
}

type Temporary = { repository: string; folder: string; worktree: string };

function removeFolder({ cleanupGit, runner, context }: DeployInput, temporary: Temporary) {
  return RemoveFolder.execute({ cleanupGit, runner, context, ...temporary });
}

// Removes the temporary folder before the error goes on, so a refusal carries what the removal
// found and a removal that failed is added to it. A defect still leaves no folder behind; it has
// no fields to carry what was found, so that goes to the report.
async function removeThenFail(
  input: DeployInput,
  temporary: Temporary,
  error: unknown,
): Promise<never> {
  let found: Record<string, unknown>;
  let left: Rejection | null = null;

  try {
    const removed = await removeFolder(input, temporary);

    found = { cleanupRemaining: removed.remaining, cleanupHelperComplete: removed.helperComplete };
  } catch (refusal) {
    if (!(refusal instanceof Rejection)) {
      throw refusal;
    }

    left = refusal;
    found = refusal.fields;
  }

  if (!(error instanceof Rejection)) {
    Object.assign(currentTrace().report, found);

    throw error;
  }

  if (left) {
    throw new Rejection([...error.errors, ...left.errors], {
      fields: { ...error.fields, ...found },
    });
  }

  throw new Rejection(error.errors, {
    fields: { ...error.fields, ...found },
    details: error.details,
  });
}

async function makeFolder(): Promise<string> {
  try {
    // Git lists worktrees by their real path, and a temporary folder is often behind a link.
    return await Deno.realPath(await Deno.makeTempDir({ prefix: 'ace-deploy-' }));
  } catch {
    return reject('deploy_temp_unavailable');
  }
}
