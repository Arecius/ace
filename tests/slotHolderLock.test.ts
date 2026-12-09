import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { lockHeld } from '@/infrastructure/localSockets.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import { readHeld } from '@/slots/queries/held.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';
import { resultOf } from './helpers/result.ts';
import { testRoot } from './helpers/testRoot.ts';

async function withPool(body: (dir: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: 'slot-lock-' });
  const dir = join(root, 'pool');
  await Deno.mkdir(dir, { mode: 0o700 });

  try {
    await body(dir);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// A holder of two cpus whose socket refuses every connection: what an ended holder leaves, and
// also what a live one shows while it is stopped or too busy to accept and its queue is full.
function refusingHolder(dir: string): string {
  const path = join(dir, `h-0000abcd-${(2000).toString(36)}-0.sock`);
  Deno.listen({ transport: 'unix', path }).close();

  return path;
}

async function present(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(() => null)) !== null;
}

cleanTest('slot holder lock: a holder that refuses while it holds its lock keeps its slots', () =>
  withPool(async (dir) => {
    const socket = refusingHolder(dir);
    const lock = join(dir, 'l-0000abcd.lock');
    await Deno.writeTextFile(lock, '');
    const holder = await Deno.open(lock, { read: true });
    await holder.lock(true);

    try {
      assertEquals(await readHeld(dir), { cpus: 2, memoryBytes: 0 });
      assertEquals([await present(socket), await present(lock)], [true, true]);

      // A request that waits counts it too, and waits for it.
      const cancel = new AbortController();
      const waits: number[] = [];

      const waited = await resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 1,
          capacity: { cpus: 2 },
          signal: cancel.signal,
          onWait: (held) => {
            waits.push(held.cpus);
            cancel.abort();
          },
        }),
      );

      assertEquals(waited.errors, [{ id: 'slot_wait_cancelled' }]);
      assertEquals(waits, [2]);
    } finally {
      holder.close();
    }

    assertEquals(await readHeld(dir), { cpus: 0, memoryBytes: 0 });
    assertEquals([await present(socket), await present(lock)], [false, false]);
  }),
);

cleanTest(
  'slot holder lock: a holder that refuses with its lock free is dropped with its files',
  () =>
    withPool(async (dir) => {
      const socket = refusingHolder(dir);
      const lock = join(dir, 'l-0000abcd.lock');
      await Deno.writeTextFile(lock, '');

      assertEquals(await readHeld(dir), { cpus: 0, memoryBytes: 0 });
      assertEquals([await present(socket), await present(lock)], [false, false]);
    }),
);

cleanTest('slot holder lock: a holder with no lock file is dropped once its socket refuses', () =>
  withPool(async (dir) => {
    const socket = refusingHolder(dir);

    assertEquals(await readHeld(dir), { cpus: 0, memoryBytes: 0 });
    assertEquals(await present(socket), false);
  }),
);

cleanTest('slot holder lock: a lease holds its lock until it is released, then removes it', () =>
  withPool(async (dir) => {
    const lease = await Acquire.execute({ dir, cpus: 1, capacity: { cpus: 2 } });

    const locks = (await Array.fromAsync(Deno.readDir(dir), ({ name }) => name)).filter((name) =>
      /^l-[0-9a-f]{8}\.lock$/.test(name),
    );

    assertEquals(locks.length, 1);
    assertEquals(await lockHeld(join(dir, locks[0])), true);

    await lease.release();

    assertEquals(await present(join(dir, locks[0])), false);
    assertEquals(await Array.fromAsync(Deno.readDir(dir), ({ name }) => name), ['pool.lock']);
  }),
);

cleanTest(
  'slot holder lock: a lock file left with no holder socket is removed by the next taker',
  () =>
    withPool(async (dir) => {
      const orphan = join(dir, 'l-0000abcd.lock');
      await Deno.writeTextFile(orphan, '');

      const lease = await Acquire.execute({ dir, cpus: 1, capacity: { cpus: 2 } });

      try {
        assertEquals(await present(orphan), false);
      } finally {
        await lease.release();
      }
    }),
);
