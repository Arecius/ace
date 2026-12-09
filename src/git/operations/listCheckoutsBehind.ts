import { basename, dirname, join, resolve } from '@std/path';
import { operation } from '@/core/operation.ts';
import { gitPointer } from '@/git/queries/gitPointer.ts';
import { recordedFolder } from '@/git/queries/recordedFolder.ts';
import { recordNames } from '@/git/queries/recordNames.ts';
import { canonical, exists, fileText } from '@/infrastructure/paths.ts';

export type ListCheckoutsBehindInput = { folder: string };

/**
 * Git.ListCheckoutsBehind: the other checkouts of the repository a linked worktree at `folder`
 * belongs to, its main one first, read from Git's files.
 *
 * @returns The checkouts; none when `folder` is no linked worktree or its link is broken.
 */
export const ListCheckoutsBehind = operation({
  name: 'Git.ListCheckoutsBehind',
  context: ({ folder }: ListCheckoutsBehindInput) => ({ folder }),
  process,
});

async function process({ folder }: ListCheckoutsBehindInput): Promise<string[]> {
  const target = await gitPointer(folder);
  const shared = target ? (await fileText(join(target, 'commondir')))?.trim() : null;

  if (!target || !shared) {
    return [];
  }

  const common = await canonical(resolve(target, shared));
  const main = await mainCheckout(common);
  const linked: string[] = [];

  for (const name of await recordNames(common)) {
    const recorded = await recordedFolder(join(common, 'worktrees', name));

    if (recorded && (await exists(recorded))) {
      linked.push(recorded);
    }
  }

  const own = await canonical(folder);

  return [...(main ? [main] : []), ...linked.sort()].filter((checkout) => checkout !== own);
}

// A repository's own checkout: the folder holding `.git`, or what a submodule's config names.
async function mainCheckout(common: string): Promise<string | null> {
  if (basename(common) === '.git') {
    return dirname(common);
  }

  const configured = (await fileText(join(common, 'config')))?.match(/^\s*worktree\s*=\s*(.+)$/m);

  return configured ? canonical(resolve(common, configured[1].trim())) : null;
}
