import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { AcquireKey } from '@/slots/operations/acquireKey.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import { askOwner } from '@/slots/queries/owner.ts';
import { until } from '../../../tests/helpers/deadline.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const first: SlotOwner = { stack: 'ace-shop-first-0000abcd', task: 'build web' };
const second: SlotOwner = { stack: 'ace-shop-second-0000abcd', task: 'build web' };
const key = `${'c'.repeat(16)}${'d'.repeat(16)}`;

async function withPool(run: (dir: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'key-' }));

  try {
    await run(join(folder, 'slots'));
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

async function names(dir: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(dir), ({ name }) => name)).sort();
}

Deno.test(
  'Slots.AcquireKey holds a key by a socket named for its first 16 characters, until released',
  () =>
    withPool(async (dir) => {
      const release = await AcquireKey.execute({
        dir,
        kind: 'builds',
        key,
        owner: first,
        onWait: () => {},
      });

      const socket = join(dir, 'builds', `${'c'.repeat(16)}.sock`);

      assertEquals(await names(join(dir, 'builds')), ['builds.lock', `${'c'.repeat(16)}.sock`]);
      assertEquals(await askOwner(socket), { owner: first, pid: Deno.pid });

      await release();

      assertEquals(await names(join(dir, 'builds')), ['builds.lock']);
    }),
);

Deno.test('Slots.AcquireKey waits while another holds the key, says who, then holds it', () =>
  withPool(async (dir) => {
    const release = await AcquireKey.execute({
      dir,
      kind: 'builds',
      key,
      owner: first,
      onWait: () => {},
    });

    const others: (SlotOwner | null)[] = [];

    const waiting = AcquireKey.execute({
      dir,
      kind: 'builds',
      key,
      owner: second,
      onWait: (other) => others.push(other),
    });

    await until('the key to be found held', () => others.length > 0);
    assertEquals(others, [first]);

    await release();
    await (
      await waiting
    )();

    assertEquals(others, [first]);
  }),
);

Deno.test('Slots.AcquireKey rejects when the folder of the keys cannot be used', () =>
  withPool(async (dir) => {
    await Deno.writeTextFile(dir, 'a file where the folder goes');

    const refused = await assertRejects(
      () => AcquireKey.execute({ dir, kind: 'builds', key, owner: first, onWait: () => {} }),
      Rejection,
    );

    assertEquals(refused.errors, [{ id: 'slot_pool_unusable' }]);
  }),
);

Deno.test('Slots.AcquireKey rejects a key whose socket path does not fit', async () => {
  const dir = join(testRoot, 'y'.repeat(100), 'slots');

  try {
    const refused = await assertRejects(
      () => AcquireKey.execute({ dir, kind: 'builds', key, owner: first, onWait: () => {} }),
      Rejection,
    );

    assertEquals(refused.errors, [{ id: 'slot_pool_unusable', reason: 'path_too_long' }]);
  } finally {
    await Deno.remove(join(testRoot, 'y'.repeat(100)), { recursive: true });
  }
});

Deno.test('Slots.AcquireKey rejects when the signal ends its wait', () =>
  withPool(async (dir) => {
    const release = await AcquireKey.execute({
      dir,
      kind: 'builds',
      key,
      owner: first,
      onWait: () => {},
    });

    const controller = new AbortController();
    let told = false;

    const waiting = assertRejects(
      () =>
        AcquireKey.execute({
          dir,
          kind: 'builds',
          key,
          owner: second,
          signal: controller.signal,
          onWait: () => {
            told = true;
          },
        }),
      Rejection,
    );

    await until('the key to be found held', () => told);
    controller.abort();

    assertEquals((await waiting).errors, [{ id: 'operation_cancelled' }]);

    await release();
  }),
);
