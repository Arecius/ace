import { join, resolve } from '@std/path';
import { fileText } from '@/infrastructure/paths.ts';

// Where a worktree's `.git` file points; null when the folder has none.
export async function gitPointer(folder: string): Promise<string | null> {
  const text = await fileText(join(folder, '.git'));
  const target = text?.match(/^gitdir: (.+)$/m)?.[1]?.trim();

  return target ? resolve(folder, target) : null;
}
