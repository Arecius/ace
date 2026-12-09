import { join } from '@std/path';

// The lock that serializes owner admission with down's live-owner check and teardown, one per
// project in the slot folder. Runs release it once their owner is registered, so pulls, tasks and
// shard teardowns never hold it.
export async function admissionLock(folder: string, project: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(project));
  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'));

  return join(folder, `w-${key.join('')}.lock`);
}
