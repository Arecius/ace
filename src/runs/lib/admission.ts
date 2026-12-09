import { join } from '@std/path';
import { withFileMutex } from '@/infrastructure/localSockets.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';

// Serialize owner admission with down's live-owner check and teardown. Runs release the mutex
// once their owner is registered, so pulls, tasks and shard teardowns never hold it.
export async function withRunAdmission<T>(project: string, work: () => Promise<T>): Promise<T> {
  const folder = slotPoolDir();
  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });

  return withFileMutex(join(folder, `w-${await projectKey(project)}.lock`), work);
}

async function projectKey(project: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(project));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
