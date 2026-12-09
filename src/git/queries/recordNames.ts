import { join } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';
import { folderEntries } from '@/infrastructure/paths.ts';

// The names of the worktree records under a repository's Git directory; none when it cannot be
// read.
export async function recordNames(common: string): Promise<string[]> {
  const entries = await folderEntries(join(common, 'worktrees')).catch(
    onSystemError<Deno.DirEntry[]>([]),
  );

  return entries.map(({ name }) => name);
}
