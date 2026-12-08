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

    assertEquals(events, ['Stacks.HoldBuilds started', 'Stacks.HoldBuilds completed']);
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
      assertEquals(events, ['Stacks.HoldBuilds started', 'Stacks.HoldBuilds rejected']);
      assertEquals(await held(slotsDir), [`${'b'.repeat(16)}.sock`]);

      await other();
    }),
);
