import type { SlotHolder } from '@/slots/pool.ts';

const ownerReadMs = 500;

// What a holder answers when connected to: who it is, then it closes. A holder that does not
// answer in time, or answers something else, is still counted, without an owner.
export async function askOwner(path: string): Promise<Pick<SlotHolder, 'owner' | 'pid'>> {
  const unknown = { owner: null, pid: null };
  let connection: Deno.UnixConn;

  try {
    connection = await Deno.connect({ transport: 'unix', path });
  } catch {
    return unknown;
  }

  const timer = setTimeout(() => connection.close(), ownerReadMs);

  try {
    const text = await new Response(connection.readable).text();
    const answer = JSON.parse(text);
    const owner = answer?.owner;

    return {
      owner:
        owner && typeof owner.stack === 'string' && typeof owner.task === 'string' ? owner : null,
      pid: typeof answer?.pid === 'number' ? answer.pid : null,
    };
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}
