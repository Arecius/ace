import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { hostCapacity } from '@/slots/lib/hostCapacity.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import { readHeld } from '@/slots/queries/held.ts';
import { readHolders } from '@/slots/queries/holders.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';
import { until } from './helpers/deadline.ts';
import { cleanTest, watchChild } from './helpers/fixtureProcesses.ts';
import { testRoot } from './helpers/testRoot.ts';
import { resultOf } from './helpers/result.ts';

const holderScript = new URL('./helpers/slotHolder.ts', import.meta.url).pathname;

// Every test has a deadline of its own, so a pool that never lets go fails the test instead of the run.
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer = 0;

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });

  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Each test works in a pool folder of its own, never the real one.
async function withPool(body: (dir: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: 'slots-' });

  try {
    await body(join(root, 'pool'));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function spawnHolder(args: string[]): Deno.ChildProcess {
  const child = new Deno.Command(Deno.execPath(), {
    args: ['run', '--quiet', '--allow-read', `--allow-write=${testRoot}`, holderScript, ...args],
    stdin: 'null',
    stdout: 'piped',
    stderr: 'inherit',
  }).spawn();

  watchChild(child);

  return child;
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';

  while (!text.includes('\n')) {
    const { value, done } = await reader.read();

    if (done) {
      break;
    }

    text += value;
  }

  await reader.cancel();

  return text.split('\n')[0];
}

const noMemory = { cpus: 0, memoryBytes: 0 };

cleanTest(
  'slot pool: the pool folder comes from ACE_SLOTS_DIR, then XDG_RUNTIME_DIR, then the temp folder',
  () => {
    const env = (values: Record<string, string>) => ({ get: (name: string) => values[name] });

    assertEquals(
      slotPoolDir(env({ ACE_SLOTS_DIR: '/srv/pool', XDG_RUNTIME_DIR: '/run/user/501' }), () => 501),
      '/srv/pool',
    );

    assertEquals(
      slotPoolDir(env({ XDG_RUNTIME_DIR: '/run/user/501' }), () => 501),
      '/run/user/501/ace/slots',
    );

    assertEquals(
      slotPoolDir(env({ TMPDIR: '/var/tmp/' }), () => 501),
      '/var/tmp/ace-slots-501',
    );

    assertEquals(
      slotPoolDir(env({}), () => 501),
      '/tmp/ace-slots-501',
    );
  },
);

cleanTest(
  'slot pool: the temp folder fallback is named for the user id, read without the sys permission',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });
    const owner = (await Deno.stat(testRoot)).uid;

    assertEquals(
      slotPoolDir({ get: (name) => (name === 'TMPDIR' ? testRoot : undefined) }),
      join(testRoot, `ace-slots-${owner}`),
    );

    const left = await Array.fromAsync(Deno.readDir(testRoot));
    assertEquals(
      left.filter(({ name }) => name.startsWith('ace-uid-')),
      [],
    );
  },
);

cleanTest('slot pool: an empty or missing pool holds nothing', async () => {
  await withPool(async (dir) => {
    assertEquals(await within(5000, readHeld(dir)), noMemory);

    await Deno.mkdir(dir, { mode: 0o700 });
    assertEquals(await within(5000, readHeld(dir)), noMemory);
  });
});

cleanTest('slot pool: a lease holds its cpus and memory until it is released', async () => {
  await withPool(async (dir) => {
    const lease = await within(
      5000,
      resultOf(() => Acquire.execute({ dir, cpus: 2, memoryBytes: 1024, capacity: { cpus: 4 } })),
    );

    assert(lease.success);
    assertEquals(lease.data.waitedMs, 0);
    assertEquals(await readHeld(dir), { cpus: 2, memoryBytes: 1024 });
    assertEquals((await Deno.stat(dir)).mode! % 0o1000, 0o700);

    await lease.data.release();
    assertEquals(await readHeld(dir), noMemory);
  });
});

cleanTest('slot pool: half cpus add up exactly and a third half waits', async () => {
  await withPool(async (dir) => {
    const capacity = { cpus: 1 };

    const first = await within(
      5000,
      resultOf(() => Acquire.execute({ dir, cpus: 0.5, capacity })),
    );

    const second = await within(
      5000,
      resultOf(() => Acquire.execute({ dir, cpus: 0.5, capacity })),
    );

    assert(first.success && second.success);
    assertEquals(await readHeld(dir), { cpus: 1, memoryBytes: 0 });

    const controller = new AbortController();

    const third = await within(
      5000,
      resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 0.5,
          capacity,
          signal: controller.signal,
          onWait: () => controller.abort(),
        }),
      ),
    );

    assertEquals(third, { success: false, errors: [{ id: 'slot_wait_cancelled' }] });

    await first.data.release();
    await second.data.release();
  });
});

cleanTest('slot pool: memory is budgeted against the memory capacity', async () => {
  await withPool(async (dir) => {
    const capacity = { cpus: 8, memoryBytes: 1000 };

    const first = await within(
      5000,
      resultOf(() => Acquire.execute({ dir, cpus: 1, memoryBytes: 600, capacity })),
    );

    assert(first.success);

    const controller = new AbortController();
    const seen: { cpus: number; memoryBytes: number }[] = [];

    const tooMuch = await within(
      5000,
      resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 1,
          memoryBytes: 600,
          capacity,
          signal: controller.signal,
          onWait: (held) => {
            seen.push(held);
            controller.abort();
          },
        }),
      ),
    );

    assertEquals(tooMuch, { success: false, errors: [{ id: 'slot_wait_cancelled' }] });
    assertEquals(seen, [{ cpus: 1, memoryBytes: 600 }]);

    const fits = await within(
      5000,
      resultOf(() => Acquire.execute({ dir, cpus: 1, memoryBytes: 400, capacity })),
    );

    assert(fits.success);
    assertEquals(fits.data.waitedMs, 0);
    assertEquals(await readHeld(dir), { cpus: 2, memoryBytes: 1000 });

    await first.data.release();
    await fits.data.release();
  });
});

cleanTest('slot pool: a request larger than the capacity fails instead of waiting', async () => {
  await withPool(async (dir) => {
    assertEquals(
      await within(
        5000,
        resultOf(() => Acquire.execute({ dir, cpus: 3, capacity: { cpus: 2 } })),
      ),
      {
        success: false,
        errors: [{ id: 'slot_request_exceeds_capacity' }],
      },
    );

    assertEquals(
      await within(
        5000,
        resultOf(() =>
          Acquire.execute({
            dir,
            cpus: 1,
            memoryBytes: 2000,
            capacity: { cpus: 2, memoryBytes: 1000 },
          }),
        ),
      ),
      { success: false, errors: [{ id: 'slot_request_exceeds_capacity' }] },
    );

    assertEquals(
      await within(
        5000,
        resultOf(() => Acquire.execute({ dir, cpus: 0, capacity: { cpus: 2 } })),
      ),
      {
        success: false,
        errors: [{ id: 'slot_request_invalid' }],
      },
    );

    assertEquals(await readHeld(dir), noMemory);
  });
});

cleanTest(
  'slot pool: a second lease waits for the first, reports the wait and how long it took',
  async () => {
    await withPool(async (dir) => {
      const capacity = { cpus: 1 };

      const first = await within(
        5000,
        resultOf(() => Acquire.execute({ dir, cpus: 1, capacity })),
      );

      assert(first.success);

      const waits: { cpus: number; memoryBytes: number }[] = [];
      let releasedAt = 0;

      const second = resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 1,
          capacity,
          pollMs: 20,
          onWait: (held) => {
            waits.push(held);
            // The first lease lets go 150 ms after the second one started waiting.
            setTimeout(async () => {
              releasedAt = performance.now();
              await first.data.release();
            }, 150);
          },
        }),
      );

      const outcome = await within(5000, second);
      assert(outcome.success);
      assert(releasedAt > 0, 'the second lease was granted before the first was released');
      assertEquals(waits, [{ cpus: 1, memoryBytes: 0 }]);
      assert(outcome.data.waitedMs >= 150, `waited ${outcome.data.waitedMs} ms`);
      assertEquals(await readHeld(dir), { cpus: 1, memoryBytes: 0 });

      await outcome.data.release();
    });
  },
);

cleanTest(
  'slot pool: a wait ends when its signal aborts, and an aborted signal never waits',
  async () => {
    await withPool(async (dir) => {
      const capacity = { cpus: 1 };

      const first = await within(
        5000,
        resultOf(() => Acquire.execute({ dir, cpus: 1, capacity })),
      );

      assert(first.success);

      const controller = new AbortController();

      const waiting = resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 1,
          capacity,
          signal: controller.signal,
          onWait: () => setTimeout(() => controller.abort(), 50),
        }),
      );

      assertEquals(await within(5000, waiting), {
        success: false,
        errors: [{ id: 'slot_wait_cancelled' }],
      });

      await first.data.release();
      assertEquals(
        await within(
          5000,
          resultOf(() => Acquire.execute({ dir, cpus: 1, capacity, signal: controller.signal })),
        ),
        { success: false, errors: [{ id: 'slot_wait_cancelled' }] },
      );

      assertEquals(await readHeld(dir), noMemory);
    });
  },
);

cleanTest(
  'slot pool: separate processes racing for one cpu never hold it at the same time',
  async () => {
    await withPool(async (dir) => {
      const log = join(dir, '..', 'race.log');

      const lines = async (kind: string) =>
        (await Deno.readTextFile(log).catch(() => ''))
          .split('\n')
          .filter((line) => line.startsWith(kind));

      // The test holds the only cpu until every child waits for it, so all of them race for it at once.
      const blocker = await within(
        5000,
        resultOf(() => Acquire.execute({ dir, cpus: 1, capacity: { cpus: 1 } })),
      );

      assert(blocker.success);
      const children = [1, 2, 3, 4].map(() => spawnHolder(['race', dir, log, '100', '20000']));
      const statuses = Promise.all(children.map((child) => child.output()));

      await within(
        20000,
        (async () => {
          while (new Set(await lines('waiting')).size < children.length) {
            await new Promise((resolve) => {
              setTimeout(resolve, 20);
            });
          }
        })(),
      );

      await blocker.data.release();

      assertEquals(
        (await within(20000, statuses)).map(({ code }) => code),
        [0, 0, 0, 0],
      );

      const spans = (await lines('held'))
        .map((line) => line.split(' ').slice(1).map(Number))
        .sort((a, b) => a[0] - b[0]);

      assertEquals(spans.length, 4);
      assertEquals(
        spans.map(([, , held]) => held),
        [1, 1, 1, 1],
      );

      for (let index = 1; index < spans.length; index += 1) {
        assert(
          spans[index][0] >= spans[index - 1][1],
          `leases overlapped: ${JSON.stringify(spans)}`,
        );
      }
    });
  },
);

cleanTest('slot pool: a killed holder frees its slot without anyone cleaning up', async () => {
  await withPool(async (dir) => {
    const child = spawnHolder(['hold', dir, '1', '20000']);
    const printed = await within(15000, firstLine(child.stdout));

    // Only the test's own child, by the pid it was started with.
    assertEquals(Number(printed), child.pid);
    assertEquals(await readHeld(dir), { cpus: 1, memoryBytes: 0 });

    child.kill('SIGKILL');
    const status = await within(5000, child.status);
    assertEquals(status.signal, 'SIGKILL');

    assertEquals(await within(5000, readHeld(dir)), noMemory);
    let waited = false;

    const lease = await within(
      5000,
      resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 1,
          capacity: { cpus: 1 },
          onWait: () => {
            waited = true;
          },
        }),
      ),
    );

    assert(lease.success);
    assertEquals(waited, false);
    assertEquals(lease.data.waitedMs, 0);

    await lease.data.release();
  });
});

cleanTest('slot pool: a holder says who holds its slots until it is killed', async () => {
  await withPool(async (dir) => {
    const owner = { stack: 'shop-review', task: 'test', shard: 2, shards: 4 };
    const child = spawnHolder(['hold', dir, '3', JSON.stringify(owner), '20000']);
    const printed = await within(15000, firstLine(child.stdout));

    assertEquals(Number(printed), child.pid);
    let holders = await within(5000, readHolders(dir));

    // A holder that is slow to answer shows no name yet; that it gives it is what is asserted.
    await until('the holder to say who it is', async () => {
      holders = await readHolders(dir);

      return holders[0]?.pid !== null;
    });

    assertEquals(holders, [{ cpus: 3, memoryBytes: 0, owner, pid: child.pid }]);

    child.kill('SIGKILL');
    await within(5000, child.status);

    assertEquals(await within(5000, readHolders(dir)), []);
  });
});

cleanTest('slot pool: a request that does not wait takes its slots over the capacity', async () => {
  await withPool(async (dir) => {
    const first = await resultOf(() => Acquire.execute({ dir, cpus: 2, capacity: { cpus: 2 } }));
    assert(first.success);

    let waited = false;

    // Over the capacity alone and over it with the other holder: it neither waits nor is refused.
    const second = await within(
      5000,
      resultOf(() =>
        Acquire.execute({
          dir,
          cpus: 3,
          capacity: { cpus: 2 },
          wait: false,
          owner: { stack: 'shop', task: 'e2e' },
          onWait: () => {
            waited = true;
          },
        }),
      ),
    );

    try {
      assert(second.success);
      assertEquals(waited, false);
      assertEquals(second.data.waitedMs, 0);
      assertEquals(await readHeld(dir), { cpus: 5, memoryBytes: 0 });

      // The others still count what it holds.
      const owners = (await readHolders(dir)).map(({ owner }) => owner?.task ?? null);
      assertEquals(owners.sort(), ['e2e', null]);
    } finally {
      await first.data.release();

      if (second.success) {
        await second.data.release();
      }
    }
  });
});

cleanTest('slot pool: a waiting request is told who holds the slots', async () => {
  await withPool(async (dir) => {
    const holder = await resultOf(() =>
      Acquire.execute({
        dir,
        cpus: 1,
        capacity: { cpus: 1 },
        owner: { stack: 'shop-review', task: 'build' },
      }),
    );

    assert(holder.success);
    const told: unknown[] = [];

    const waiting = resultOf(() =>
      Acquire.execute({
        dir,
        cpus: 1,
        capacity: { cpus: 1 },
        pollMs: 5,
        onWait: (held, holders) => {
          told.push({ held, owners: holders.map(({ owner }) => owner) });
          holder.data.release();
        },
      }),
    );

    const lease = await within(5000, waiting);
    assert(lease.success);
    await lease.data.release();

    assertEquals(told, [
      { held: { cpus: 1, memoryBytes: 0 }, owners: [{ stack: 'shop-review', task: 'build' }] },
    ]);
  });
});

Deno.test(
  "host capacity: three quarters of the engine's cpus unless ACE_HOST_CPUS says",
  async () => {
    const env = (value?: string) => ({
      get: (name: string) => (name === 'ACE_HOST_CPUS' ? value : undefined),
    });

    const engine = (cpus: number) => ({ cpus, memoryBytes: 1024 });

    assertEquals(
      await resultOf(() => hostCapacity(engine(16), env())),
      succeed({ cpus: 12, memoryBytes: 1024 }),
    );

    assertEquals(
      await resultOf(() => hostCapacity(engine(10), env())),
      succeed({ cpus: 7, memoryBytes: 1024 }),
    );

    assertEquals(
      await resultOf(() => hostCapacity(engine(1), env())),
      succeed({ cpus: 1, memoryBytes: 1024 }),
    );

    assertEquals(
      await resultOf(() => hostCapacity(engine(16), env(''))),
      succeed({ cpus: 12, memoryBytes: 1024 }),
    );

    assertEquals(
      await resultOf(() => hostCapacity(engine(16), env('6'))),
      succeed({ cpus: 6, memoryBytes: 1024 }),
    );

    assertEquals(
      await resultOf(() => hostCapacity(engine(16), env('2.5'))),
      succeed({ cpus: 2.5, memoryBytes: 1024 }),
    );

    // More than the engine has is allowed: the user decides how far to oversubscribe.
    assertEquals(
      await resultOf(() => hostCapacity(engine(4), env('32'))),
      succeed({ cpus: 32, memoryBytes: 1024 }),
    );

    for (const bad of ['0', '-2', 'many', 'Infinity']) {
      assertEquals(await resultOf(() => hostCapacity(engine(16), env(bad))), {
        success: false,
        errors: [{ id: 'host_cpus_invalid' }],
      });
    }
  },
);

cleanTest('slot pool: a pool folder that is a file or open to others is refused', async () => {
  await withPool(async (dir) => {
    const request = { cpus: 1, capacity: { cpus: 1 } };

    await Deno.writeTextFile(dir, '');
    assertEquals(
      await within(
        5000,
        resultOf(() => Acquire.execute({ dir, ...request })),
      ),
      {
        success: false,
        errors: [{ id: 'slot_pool_unusable' }],
      },
    );

    await Deno.remove(dir);
    await Deno.mkdir(dir);
    await Deno.chmod(dir, 0o755);
    assertEquals(
      await within(
        5000,
        resultOf(() => Acquire.execute({ dir, ...request })),
      ),
      {
        success: false,
        errors: [{ id: 'slot_pool_unusable' }],
      },
    );
  });
});

// A pool folder that leaves the counted holder of one cpu a socket path of exactly `bytes` bytes.
function poolFolderFor(root: string, bytes: number): string {
  const holder = '/h-00000000-rs-0.sock';
  const padding = bytes - root.length - '/'.length - holder.length;
  assert(padding > 0, `the test root is too long for a ${bytes}-byte socket path`);

  return join(root, 'p'.repeat(padding));
}

cleanTest(
  'slot pool: a slot folder too long for a socket path is refused and still read',
  async () => {
    await withPool(async (dir) => {
      const env = {
        get: (name: string) => (name === 'ACE_SLOTS_DIR' ? join(dir, 'd'.repeat(120)) : undefined),
      };

      const longDir = slotPoolDir(env);

      assertEquals(
        await within(
          5000,
          resultOf(() => Acquire.execute({ dir: longDir, cpus: 1, capacity: { cpus: 1 } })),
        ),
        {
          success: false,
          errors: [{ id: 'slot_pool_unusable', reason: 'path_too_long' }],
        },
      );

      assertEquals(await within(5000, readHeld(longDir)), noMemory);

      // A holder there cannot be reached to ask whether it lives, so it counts as held.
      await Deno.mkdir(longDir, { recursive: true });
      await Deno.writeTextFile(join(longDir, 'h-00000000-rs-0.sock'), '');
      assertEquals(await within(5000, readHeld(longDir)), { cpus: 1, memoryBytes: 0 });
    });
  },
);

cleanTest(
  'slot pool: a socket path of 103 bytes is taken and one of 104 bytes is refused',
  async () => {
    await withPool(async (dir) => {
      const request = { cpus: 1, capacity: { cpus: 1 } };
      const root = join(dir, '..');

      const fits = await within(
        5000,
        resultOf(() => Acquire.execute({ dir: poolFolderFor(root, 103), ...request })),
      );

      assert(fits.success);
      await fits.data.release();

      assertEquals(
        await within(
          5000,
          resultOf(() => Acquire.execute({ dir: poolFolderFor(root, 104), ...request })),
        ),
        {
          success: false,
          errors: [{ id: 'slot_pool_unusable', reason: 'path_too_long' }],
        },
      );
    });
  },
);

// More probes than any listen backlog (Linux 1024 here, macOS 128). Were a holder never to accept
// them, its queue would fill: Linux then answers a connection with EAGAIN and macOS with a refusal,
// which a reader takes for a holder that is gone.
const probes = 1500;

// macOS now and then fails a connect to a live unix socket with EINVAL; one retry rules that out.
async function connectDirectly(path: string): Promise<Deno.UnixConn> {
  try {
    return await Deno.connect({ transport: 'unix', path });
  } catch (error) {
    if (!(error instanceof TypeError) || !/os error 22/.test(error.message)) {
      throw error;
    }

    return Deno.connect({ transport: 'unix', path });
  }
}

cleanTest('slot pool: a live holder answers every probe and its queue never fills', async () => {
  await withPool(async (dir) => {
    const child = spawnHolder(['hold', dir, '1', '30000']);

    try {
      const printed = await within(15000, firstLine(child.stdout));
      assertEquals(Number(printed), child.pid);

      const [holder] = (await Array.fromAsync(Deno.readDir(dir)))
        .map(({ name }) => name)
        .filter((name) => name.startsWith('h-'));

      await within(
        20000,
        (async () => {
          for (let probe = 0; probe < probes; probe += 1) {
            assertEquals(await readHeld(dir), { cpus: 1, memoryBytes: 0 }, `probe ${probe}`);
          }
        })(),
      );

      // readHeld counts a holder it cannot reach as held, so connect directly: the queue drained.
      const connection = await within(5000, connectDirectly(join(dir, holder)));

      connection.close();
      assert(await Deno.lstat(join(dir, holder)), 'the live holder was removed');
    } finally {
      child.kill('SIGKILL');
      await within(5000, child.status);
    }
  });
});

cleanTest(
  'slot pool: a cancel that comes while the pool mutex is busy grants nothing',
  async () => {
    await withPool(async (dir) => {
      // The test's own child holds pool.lock for 1.5 s; the cancel comes while Slots.Acquire waits.
      const child = spawnHolder(['lock', dir, '1500', '15000']);
      assertEquals(Number(await within(15000, firstLine(child.stdout))), child.pid);

      const controller = new AbortController();

      const waiting = resultOf(() =>
        Acquire.execute({ dir, cpus: 1, capacity: { cpus: 1 }, signal: controller.signal }),
      );

      setTimeout(() => controller.abort(), 200);

      assertEquals(await within(10000, waiting), {
        success: false,
        errors: [{ id: 'slot_wait_cancelled' }],
      });

      assertEquals((await within(5000, child.status)).code, 0);
      assertEquals(await readHeld(dir), noMemory);
    });
  },
);
