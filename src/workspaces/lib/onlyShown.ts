import type { PrunedStack } from '@/workspaces/operations/prune.ts';

// What the user was shown, as long as each stack is still unused in the same way; a stack that
// went, or that now has containers where it had none (or the reverse), is left alone. Objects
// that appeared in a shown stack since are not removed, those that went are not asked for.
export function onlyShown(
  shown: PrunedStack[],
  unused: PrunedStack[],
): { stacks: PrunedStack[]; skipped: string[] } {
  const stacks: PrunedStack[] = [];
  const skipped: string[] = [];

  for (const stack of shown) {
    const now = unused.find(({ composeProject }) => composeProject === stack.composeProject);

    if (!now || now.folder !== stack.folder || now.owner !== stack.owner) {
      skipped.push(stack.composeProject);
    } else {
      stacks.push({
        ...stack,
        containers: still(stack.containers, now.containers),
        networks: still(stack.networks, now.networks),
        volumes: still(stack.volumes, now.volumes),
        ...(stack.keptVolumes
          ? { keptVolumes: still(stack.keptVolumes, now.keptVolumes ?? []) }
          : {}),
        images: still(stack.images, now.images),
      });
    }
  }

  return { stacks, skipped };
}

// The ids that are still among the current ones.
function still(ids: string[], current: string[]): string[] {
  return ids.filter((id) => current.includes(id));
}
