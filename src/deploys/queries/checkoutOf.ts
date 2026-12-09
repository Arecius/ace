import type { Git } from '@/infrastructure/git.ts';
import { reachableStrictly } from '@/infrastructure/paths.ts';

// The top of the checkout a deploy works on, or null when there is none. A declared repository is
// a checkout of its own, so a folder that only sits inside another one is no repository, even
// though Git would answer for it.
export async function checkoutOf(
  git: Git,
  folder: string,
  declared: boolean,
): Promise<string | null> {
  if (!(await reachableStrictly(folder))) {
    return null;
  }

  const top = await git.checkoutTop(folder);

  if (!declared || top === null) {
    return top;
  }

  return top === (await Deno.realPath(folder)) ? top : null;
}
