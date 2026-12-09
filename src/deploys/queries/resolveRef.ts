import type { Git } from '@/git/lib/client.ts';
import { FetchBranchOnOrigin } from '@/git/operations/fetchBranchOnOrigin.ts';
import { FetchCommit } from '@/git/operations/fetchCommit.ts';
import { FetchRefExists } from '@/git/operations/fetchRefExists.ts';
import { FetchRefFormatValid } from '@/git/operations/fetchRefFormatValid.ts';

// `tag` is the tag's plain name, when the ref named a tag.
type ResolvedRef = { commit: string | null; error: string | null; tag?: string };

// The commit a ref means. A name that is both a tag and a branch is refused, because either guess
// could deploy the wrong thing; `refs/tags/<name>` and `origin/<name>` say which one. What the
// ref itself refuses is the `error` of the answer; a Git that cannot say is a rejection.
export async function resolveRef(input: {
  git: Git;
  root: string;
  ref: string;
}): Promise<ResolvedRef> {
  const { git, root, ref } = input;

  if (!ref || ref.startsWith('-') || ref.includes('\0')) {
    return refused('deploy_ref_invalid');
  }

  // Revision syntax such as `HEAD~1` is no name: like a sha, it means a commit.
  if (!(await FetchRefFormatValid.execute({ git, path: root, ref }))) {
    return resolveCommit(git, root, ref);
  }

  const branch = ref.replace(/^(refs\/)?heads\//, '');
  const tagName = ref.replace(/^(refs\/)?tags\//, '');
  const tag = await FetchRefExists.execute({ git, path: root, ref: `refs/tags/${tagName}` });
  const local = await FetchRefExists.execute({ git, path: root, ref: `refs/heads/${branch}` });
  const remote = await FetchBranchOnOrigin.execute({ git, path: root, branch });

  if (tag && (local || remote)) {
    return refused('deploy_ref_ambiguous');
  }

  if (remote) {
    return resolveBranch(git, root, branch, local);
  }

  if (local) {
    return refused('deploy_commit_unpublished');
  }

  const resolved = await resolveCommit(git, root, ref);

  return tag ? { ...resolved, tag: tagName } : resolved;
}

// A branch means what origin has: a local branch that differs from it, or that origin does not
// have, is refused, so a stale or unpushed branch never deploys.
async function resolveBranch(
  git: Git,
  root: string,
  branch: string,
  local: boolean,
): Promise<ResolvedRef> {
  const published = await FetchCommit.execute({
    git,
    path: root,
    revision: `refs/remotes/origin/${branch}`,
  });

  const held = local
    ? await FetchCommit.execute({ git, path: root, revision: `refs/heads/${branch}` })
    : published;

  return { commit: published, error: held === published ? null : 'deploy_branch_differs' };
}

async function resolveCommit(git: Git, root: string, revision: string): Promise<ResolvedRef> {
  const commit = await FetchCommit.execute({ git, path: root, revision });

  return { commit, error: commit ? null : 'deploy_ref_unresolved' };
}

function refused(error: string): ResolvedRef {
  return { commit: null, error };
}
