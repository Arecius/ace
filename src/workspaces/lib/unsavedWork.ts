import { join, relative } from '@std/path';
import type { Git } from '@/infrastructure/git.ts';
import type { Manifest } from '@/projects/schemas.ts';

type UnsavedWorkInput = {
  git: Git;
  path: string;
  workspaceRoot: string;
  repository: Manifest['repositories'][string];
};

// What a worktree holds that no branch or remote does: uncommitted or untracked changes, except
// the environment files Ace copied into it, and commits that only this checkout has.
export async function unsavedWork(input: UnsavedWorkInput): Promise<string[]> {
  const { git, path, workspaceRoot, repository } = input;

  const status = await git.status(path, {
    ignore: repository.environmentFiles.map((file) => file.destination),
  });

  const unpublished = await git.unpublishedCommits(path);
  const place = relative(workspaceRoot, path) || '.';

  return [
    ...status.map((entry) => `${entry.slice(0, 3)}${join(place, entry.slice(3))}`),
    ...(unpublished > 0 ? [`${place}: ${unpublished} unpublished commit(s)`] : []),
  ];
}
