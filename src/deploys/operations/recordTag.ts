import { recordChange, updateChange } from '@/core/changes.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, Rejection } from '@/core/operation.ts';
import { deployTagTimeoutMs, pendingTagRef, pushTagCommand } from '@/deploys/lib/tags.ts';
import type { Git } from '@/git/lib/client.ts';
import { CreateTag } from '@/git/operations/createTag.ts';
import { PushTag } from '@/git/operations/pushTag.ts';
import { UpdateRef } from '@/git/operations/updateRef.ts';

type RecordTagInput = {
  // Built on a signal of its own: the tag is still pushed after the deploy was cancelled.
  tagGit: Git;
  // Built on a signal the caller never aborts.
  cleanupGit: Git;
  // A line for the person at the terminal; nothing with --json.
  notice: NoticeSink;
  // `push` sends the tag to origin; `local` keeps it in the checkout.
  mode: 'push' | 'local';
  repository: string;
  commit: string;
  tag: string;
};

type Tagged = { repository: string; commit: string; tag: string };

/**
 * Deploys.RecordTag: records the outcome of a deploy as a tag. The deploy happened whatever comes
 * of this, so its caller adds a refusal to the deploy's result. A push is made from the primary
 * repository, so no local tag is ever made for it.
 *
 * @returns Nothing.
 * @error `deploy_tag_push_failed`: the tag could not be pushed; the field `tagPush` has the tag,
 *   the command that pushes it, what Git said, whether `ace deploys` still shows the deploy
 *   (`recorded`) and, when Git never finished, why (`reason`).
 * @error `deploy_tag_failed`: the local tag could not be made; the field `tagLocal` has the tag and
 *   what Git said.
 */
export const RecordTag = operation({
  name: 'Deploys.RecordTag',

  process,
});

async function process(input: RecordTagInput): Promise<void> {
  const { tagGit, cleanupGit, notice, mode, repository, commit, tag } = input;

  if (mode === 'push') {
    notice({ id: 'deploy_tag_pushing', tag });

    await pushTag(tagGit, cleanupGit, { repository, commit, tag });
  } else {
    await keepLocally(cleanupGit, { repository, commit, tag });
    notice({ id: 'deploy_tag_kept', tag });
    recordChange('localTags', { tag, commit });
  }
}

async function keepLocally(git: Git, { repository, commit, tag }: Tagged): Promise<void> {
  try {
    await CreateTag.execute({ git, path: repository, tag, commit });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    throw new Rejection(['deploy_tag_failed'], {
      fields: { tagLocal: { tag, stderr: error.details?.stderr ?? '' } },
    });
  }
}

async function pushTag(tagGit: Git, cleanupGit: Git, tagged: Tagged): Promise<void> {
  const { repository, commit, tag } = tagged;

  const pushStops: Record<string, string> = {
    operation_cancelled: 'The push was abandoned at the second cancel.',
    operation_timeout: `The push hit its deadline of ${deployTagTimeoutMs / 1000} seconds.`,
  };

  const push = recordChange('tagPushes', { tag, commit, pushed: false });

  try {
    await PushTag.execute({
      git: tagGit,
      path: repository,
      commit,
      tag,
      timeoutMs: deployTagTimeoutMs,
    });

    updateChange('tagPushes', push, { pushed: true });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    const reason = pushStops[error.errors[0].id];

    throw new Rejection(['deploy_tag_push_failed'], {
      fields: {
        tagPush: {
          tag,
          command: pushTagCommand(repository, commit, tag),
          stderr: error.details?.stderr ?? '',
          // Kept here so `ace deploys` still shows this deploy until the tag reaches origin.
          recorded: await keptInCheckout(cleanupGit, tagged),
          ...(reason ? { reason } : {}),
        },
      },
    });
  }
}

async function keptInCheckout(git: Git, { repository, commit, tag }: Tagged): Promise<boolean> {
  try {
    await UpdateRef.execute({ git, path: repository, ref: pendingTagRef(tag), commit });

    return true;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return false;
  }
}
