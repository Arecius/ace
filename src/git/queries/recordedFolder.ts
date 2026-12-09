import { dirname, join, resolve } from '@std/path';
import { canonical, fileText } from '@/infrastructure/paths.ts';

// The worktree folder a `worktrees/<id>` record names.
export async function recordedFolder(record: string): Promise<string | null> {
  const back = (await fileText(join(record, 'gitdir')))?.trim();

  return back ? canonical(dirname(resolve(record, back))) : null;
}
