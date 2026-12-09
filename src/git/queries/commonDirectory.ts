import { join, resolve } from '@std/path';
import { canonical, exists, fileText } from '@/infrastructure/paths.ts';
import { gitPointer } from '@/git/queries/gitPointer.ts';

// The Git directory every worktree of a checkout shares; null when it is no checkout.
export async function commonDirectory(checkout: string): Promise<string | null> {
  const target = (await gitPointer(checkout)) ?? join(checkout, '.git');
  const shared = (await fileText(join(target, 'commondir')))?.trim();

  return (await exists(target)) ? canonical(shared ? resolve(target, shared) : target) : null;
}
