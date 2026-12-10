import { join, resolve } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import type { ComposeModel } from '@/docker/docker.ts';
import { type Checkout, mountedDirectories } from '@/stacks/lib/gitMounts.ts';
import { alternateObjectDirectories } from '@/stacks/queries/alternateObjectDirectories.ts';

// Read only by `Stacks.Prepare`; kept apart from it for its size.

type GitMountsRequest = {
  repositoryRoots: string[];
  model: ComposeModel;
  alternatesOnly: boolean;
};

// For each service, the Git directories its bind mounts point at but do not contain: a bind that
// holds a worktree's root lets Git inside the container find `.git`, and then its target.
export async function gitDirectoriesByService(
  request: GitMountsRequest,
): Promise<Record<string, string[]>> {
  const { repositoryRoots, model, alternatesOnly } = request;
  const checkouts: Checkout[] = [];

  for (const folder of repositoryRoots) {
    const root = await canonical(folder);
    const gitDirectory = await sharedGitDirectory(root);

    const alternates = await alternateObjectDirectories(
      join(gitDirectory ?? join(root, '.git'), 'objects'),
    );

    if (alternates.length || (!alternatesOnly && gitDirectory)) {
      checkouts.push({ root, gitDirectory, alternates });
    }
  }

  const needed: Record<string, string[]> = {};

  for (const [name, service] of Object.entries(model.services)) {
    const sources: string[] = [];

    for (const mount of service.volumes ?? []) {
      if (mount.type === 'bind' && mount.source) {
        sources.push(await canonical(mount.source));
      }
    }

    const unique = [
      ...new Set(checkouts.flatMap((checkout) => mountedDirectories(checkout, sources))),
    ];

    if (unique.length) {
      needed[name] = unique;
    }
  }

  return needed;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.IsADirectory) {
      return null;
    }

    throw error;
  }
}

// A worktree's `.git` is a file naming its folder in the primary Git directory, and that folder's
// `commondir` names the primary Git directory itself. `null` for a checkout with a real `.git`.
async function sharedGitDirectory(checkout: string): Promise<string | null> {
  const pointer = await readText(join(checkout, '.git'));
  const gitdir = pointer?.match(/^gitdir: (.+)$/m)?.[1]?.trim();

  if (!gitdir) {
    return null;
  }

  const own = resolve(checkout, gitdir);
  const common = (await readText(join(own, 'commondir')))?.trim();

  return canonical(common ? resolve(own, common) : own);
}
