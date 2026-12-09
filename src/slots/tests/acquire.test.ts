import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { Acquire, type AcquireInput } from '@/slots/operations/acquire.ts';
import { readHeld } from '@/slots/queries/held.ts';

const root = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

function tracing() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ event, operation, context }) => {
      events.push(`${operation} ${event} ${JSON.stringify(context)}`);
    },
  };

  return { trace, events };
}

async function withPool(body: (dir: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(root, { recursive: true });
  const folder = await Deno.makeTempDir({ dir: root, prefix: 'acquire-' });

  try {
    await body(join(folder, 'pool'));
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

async function rejectionOf(input: AcquireInput) {
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => Acquire.execute(input)),
    Rejection,
  );

  return { errors: rejection.errors, events };
}

Deno.test('Slots.Acquire holds the slots until the lease is released', async () => {
  await withPool(async (dir) => {
    const { trace, events } = tracing();

    const lease = await runWithTrace(trace, () =>
      Acquire.execute({ dir, cpus: 1.5, memoryBytes: 2048, capacity: { cpus: 4 } }),
    );

    assertEquals(lease.waitedMs, 0);
    assertEquals(await readHeld(dir), { cpus: 1.5, memoryBytes: 2048 });
    assertEquals(events, ['Slots.Acquire started {}', 'Slots.Acquire completed {}']);

    await lease.release();

    assertEquals(await readHeld(dir), { cpus: 0, memoryBytes: 0 });
    assertEquals(await Array.fromAsync(Deno.readDir(dir), ({ name }) => name), ['pool.lock']);
  });
});

Deno.test('Slots.Acquire rejects cpus that are not above zero', async () => {
  await withPool(async (dir) => {
    const { errors, events } = await rejectionOf({ dir, cpus: 0, capacity: { cpus: 2 } });

    assertEquals(errors, [{ id: 'slot_request_invalid' }]);

    assertEquals(events, [
      'Slots.Acquire started {}',
      'Slots.Acquire rejected {"errors":[{"id":"slot_request_invalid"}]}',
    ]);
  });
});

Deno.test('Slots.Acquire rejects a waiting request larger than the capacity', async () => {
  await withPool(async (dir) => {
    const { errors } = await rejectionOf({ dir, cpus: 3, capacity: { cpus: 2 } });

    assertEquals(errors, [{ id: 'slot_request_exceeds_capacity' }]);
  });
});

Deno.test('Slots.Acquire rejects a pool folder that is a file', async () => {
  await withPool(async (dir) => {
    await Deno.mkdir(join(dir, '..'), { recursive: true });
    await Deno.writeTextFile(dir, '');

    const { errors } = await rejectionOf({ dir, cpus: 1, capacity: { cpus: 2 } });

    assertEquals(errors, [{ id: 'slot_pool_unusable' }]);
  });
});

Deno.test('Slots.Acquire rejects a pool folder too long for its socket paths', async () => {
  const dir = join(root, 'x'.repeat(100));
  const { errors } = await rejectionOf({ dir, cpus: 1, capacity: { cpus: 2 } });

  assertEquals(errors, [{ id: 'slot_pool_unusable', reason: 'path_too_long' }]);
});

Deno.test('Slots.Acquire rejects when its signal ended the request', async () => {
  await withPool(async (dir) => {
    const controller = new AbortController();
    controller.abort();

    const { errors } = await rejectionOf({
      dir,
      cpus: 1,
      capacity: { cpus: 2 },
      signal: controller.signal,
    });

    assertEquals(errors, [{ id: 'slot_wait_cancelled' }]);
    assertEquals(await readHeld(dir), { cpus: 0, memoryBytes: 0 });
  });
});
