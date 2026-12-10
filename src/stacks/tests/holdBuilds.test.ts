import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import type { Notice } from '@/core/notice.ts';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import { HoldBuilds } from '@/stacks/operations/holdBuilds.ts';
import { tracing } from './fakes.ts';
import { until, within } from '../../../tests/helpers/deadline.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const first: SlotOwner = { stack: 'ace-shop-first-0000abcd', task: 'build web' };
const second: SlotOwner = { stack: 'ace-shop-second-0000abcd', task: 'build web' };
const hashA = 'a'.repeat(32);
const hashB = 'b'.repeat(32);

async function withSlots(run: (slotsDir: () => string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'hold-' }));

  try {
    await run(() => join(folder, 'slots'));
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

// The locks held now, by the name of their socket.
async function held(slotsDir: () => string): Promise<string[]> {
  const names: string[] = [];

  for await (const entry of Deno.readDir(join(slotsDir(), 'builds'))) {
    if (entry.name.endsWith('.sock')) {
      names.push(entry.name);
    }
  }

  return names.sort();
}

Deno.test('Stacks.HoldBuilds holds each hash once, however many are given, until released', () =>
  withSlots(async (slotsDir) => {
    const { trace, events } = tracing();

    const release = await runWithTrace(trace, () =>
      HoldBuilds.execute({
        slotsDir,
        notice: () => {},
        hashes: [hashB, hashA, hashB],
        owner: first,
      }),
    );

    assertEquals(events, [
      'Stacks.HoldBuilds started',
      'Slots.AcquireKey started',
      'Slots.AcquireKey completed',
      'Slots.AcquireKey started',
      'Slots.AcquireKey completed',
      'Stacks.HoldBuilds completed',
    ]);

    assertEquals(await held(slotsDir), [`${'a'.repeat(16)}.sock`, `${'b'.repeat(16)}.sock`]);

    await release();

    assertEquals(await held(slotsDir), []);
  }),
);

Deno.test('Stacks.HoldBuilds waits for another holder, says who it waits for, then holds', () =>
  withSlots(async (slotsDir) => {
    const release = await HoldBuilds.execute({
      slotsDir,
      notice: () => {},
      hashes: [hashA],
      owner: first,
    });

    const notices: Notice[] = [];
    let holding = false;

    const waiting = HoldBuilds.execute({
      slotsDir,
      notice: (notice) => {
        notices.push(notice);
      },
      hashes: [hashA],
      owner: second,
    }).then((later) => {
      holding = true;

      return later;
    });

    await until('a notice that the build lock is held', () => notices.length > 0);

    assertEquals(notices, [{ id: 'build_identical_waiting', stack: first.stack }]);
    assertEquals(holding, false);

    await release();

    const later = await within('the build lock to be released', waiting);

    assertEquals(holding, true);
    assertEquals(notices.length, 1);

    await later();
  }),
);

Deno.test('Stacks.HoldBuilds rejects when its folder cannot be used', () =>
  withSlots(async (slotsDir) => {
    await Deno.writeTextFile(slotsDir(), 'a file where the folder goes');

    const rejection = await assertRejects(
      () => HoldBuilds.execute({ slotsDir, notice: () => {}, hashes: [hashA], owner: first }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'slot_pool_unusable' }]);
  }),
);

Deno.test('Stacks.HoldBuilds rejects when the socket path of the lock does not fit', async () => {
  const slotsDir = () => join(testRoot, 'x'.repeat(100), 'slots');

  const rejection = await assertRejects(
    () => HoldBuilds.execute({ slotsDir, notice: () => {}, hashes: [hashA], owner: first }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'slot_pool_unusable', reason: 'path_too_long' }]);
});

Deno.test(
  'Stacks.HoldBuilds rejects when cancelled while it waits, and lets go of what it held',
  () =>
    withSlots(async (slotsDir) => {
      const other = await HoldBuilds.execute({
        slotsDir,
        notice: () => {},
        hashes: [hashB],
        owner: first,
      });

      const controller = new AbortController();
      const notices: Notice[] = [];
      const { trace, events } = tracing();

      const cancelled = assertRejects(
        () =>
          runWithTrace(trace, () =>
            HoldBuilds.execute({
              slotsDir,
              notice: (notice) => {
                notices.push(notice);
              },
              signal: controller.signal,
              hashes: [hashA, hashB],
              owner: second,
            }),
          ),
        Rejection,
      );

      await until('a notice that the build lock is held', () => notices.length > 0);

      assertEquals(await held(slotsDir), [`${'a'.repeat(16)}.sock`, `${'b'.repeat(16)}.sock`]);

      controller.abort();

      const rejection = await cancelled;

      assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
      assertEquals(events, [
        'Stacks.HoldBuilds started',
        'Slots.AcquireKey started',
        'Slots.AcquireKey completed',
        'Slots.AcquireKey started',
        'Slots.AcquireKey rejected',
        'Stacks.HoldBuilds rejected',
      ]);

      assertEquals(await held(slotsDir), [`${'b'.repeat(16)}.sock`]);

      await other();
    }),
);

// The socket of the lock on `hash`, as HoldBuilds names it, in a folder it accepts.
async function lockPath(slotsDir: () => string, hash: string): Promise<string> {
  const dir = join(slotsDir(), 'builds');
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });

  return join(dir, `${hash.slice(0, 16)}.sock`);
}

// A live holder that is slow: it accepts every connection and keeps it open without answering,
// as a holder under load does, until it lets go of the lock the way a holder does.
function slowHolder(path: string) {
  const listener = Deno.listen({ transport: 'unix', path });
  const connections: Deno.Conn[] = [];
  let accepted = 0;

  const accepting = (async () => {
    for await (const connection of listener) {
      accepted += 1;
      connections.push(connection);
    }
  })().catch(() => {});

  return {
    accepted: () => accepted,
    release: async () => {
      listener.close();
      await accepting;

      for (const connection of connections) {
        try {
          connection.close();
        } catch {
          // Closed by the asker's own deadline.
        }
      }

      await Deno.remove(path);
    },
  };
}

// Counts how many hold the lock at once, and the most that ever did.
function holderCount() {
  const count = { now: 1, most: 1 };

  return {
    count,
    took: <T>(release: T) => {
      count.now += 1;
      count.most = Math.max(count.most, count.now);

      return release;
    },
  };
}

Deno.test('Stacks.HoldBuilds keeps waiting for a live holder that answers late', () =>
  withSlots(async (slotsDir) => {
    const path = await lockPath(slotsDir, hashA);
    const slow = slowHolder(path);
    const holders = holderCount();
    const notices: Notice[] = [];

    const waiting = HoldBuilds.execute({
      slotsDir,
      notice: (notice) => {
        notices.push(notice);
      },
      hashes: [hashA],
      owner: second,
    }).then(holders.took);

    await until(
      'the waiter to ask the slow holder three times, or to take its lock',
      () => slow.accepted() >= 3 || holders.count.now > 1,
    );

    assertEquals(holders.count.most, 1);
    assertEquals(notices, [{ id: 'build_identical_waiting', stack: null }]);

    await slow.release();
    holders.count.now -= 1;

    const later = await within('the build lock to be released', waiting);

    assertEquals(holders.count, { now: 1, most: 1 });
    assertEquals(await held(slotsDir), [`${'a'.repeat(16)}.sock`]);

    await later();
  }),
);

Deno.test('Stacks.HoldBuilds waits for a live holder whose process cannot accept', () =>
  withSlots(async (slotsDir) => {
    const path = await lockPath(slotsDir, hashA);
    // A listener that never accepts is what a holder whose event loop is busy looks like: the
    // system completes the connect and nobody answers.
    const busy = Deno.listen({ transport: 'unix', path });
    const holders = holderCount();
    const notices: Notice[] = [];

    const waiting = HoldBuilds.execute({
      slotsDir,
      notice: (notice) => {
        notices.push(notice);
      },
      hashes: [hashA],
      owner: second,
    }).then(holders.took);

    await until(
      'the waiter to wait, or to take the lock',
      () => notices.length > 0 || holders.count.now > 1,
    );

    assertEquals(holders.count.most, 1);
    assertEquals(notices, [{ id: 'build_identical_waiting', stack: null }]);

    busy.close();
    await Deno.remove(path);
    holders.count.now -= 1;

    const later = await within('the build lock to be released', waiting);

    assertEquals(holders.count, { now: 1, most: 1 });

    await later();
  }),
);

Deno.test('Stacks.HoldBuilds lets go without removing a socket that took its place', () =>
  withSlots(async (slotsDir) => {
    const release = await HoldBuilds.execute({
      slotsDir,
      notice: () => {},
      hashes: [hashA],
      owner: first,
    });

    const path = await lockPath(slotsDir, hashA);
    await Deno.remove(path);
    const taker = Deno.listen({ transport: 'unix', path });

    try {
      await release();

      assertEquals(await held(slotsDir), [`${'a'.repeat(16)}.sock`]);
      (await Deno.connect({ transport: 'unix', path })).close();
    } finally {
      taker.close();
    }
  }),
);

// A live holder that has not accepted for a moment: connections fill its accept queue until the
// system refuses the next one (on macOS; Linux says the connect would block), then it accepts and
// answers each as a holder does.
async function fullHolder(path: string) {
  const listener = Deno.listen({ transport: 'unix', path });
  const queued: Deno.Conn[] = [];

  for (let i = 0; i < 1024; i += 1) {
    try {
      queued.push(await Deno.connect({ transport: 'unix', path }));
    } catch {
      break;
    }
  }

  let accepting: Promise<void> = Promise.resolve();
  const answer = new TextEncoder().encode(`${JSON.stringify({ owner: first, pid: 1 })}\n`);

  return {
    queued: queued.length,
    accept: () => {
      accepting = (async () => {
        for await (const connection of listener) {
          await connection.write(answer).catch(() => {});
          connection.close();
        }
      })().catch(() => {});
    },
    release: async () => {
      listener.close();
      await accepting;
      queued.forEach((connection) => connection.close());
      await Deno.remove(path);
    },
  };
}

Deno.test('Stacks.HoldBuilds waits for a live holder whose accept queue is full for a moment', () =>
  withSlots(async (slotsDir) => {
    const path = await lockPath(slotsDir, hashA);
    const full = await fullHolder(path);
    const holders = holderCount();
    const notices: Notice[] = [];

    assertEquals(full.queued > 0, true);

    const waiting = HoldBuilds.execute({
      slotsDir,
      notice: (notice) => {
        notices.push(notice);
      },
      hashes: [hashA],
      owner: second,
    }).then(holders.took);

    // The queue frees well inside the pauses a refused connect is retried after, and after the
    // waiter's first connect, which the full queue refuses.
    setTimeout(full.accept, 30);

    await until(
      'the waiter to wait, or to take the lock',
      () => notices.length > 0 || holders.count.now > 1,
    );

    assertEquals(holders.count.most, 1);
    // Whether the holder got to say who it is depends on how soon it answers; that it kept the
    // lock does not.
    assertEquals(
      notices.map((notice) => notice.id),
      ['build_identical_waiting'],
    );

    await full.release();
    holders.count.now -= 1;

    const later = await within('the build lock to be released', waiting);

    assertEquals(holders.count, { now: 1, most: 1 });

    await later();
  }),
);
