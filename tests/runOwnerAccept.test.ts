import { assertEquals } from '@std/assert';
import type { Notice } from '@/core/notice.ts';
import { acceptEach } from '@/infrastructure/localSockets.ts';
import { Cancel } from '@/runs/operations/cancel.ts';
import { Open } from '@/runs/operations/open.ts';
import { testRoot } from './helpers/derivedProject.ts';
import { cleanTest, watchChild } from './helpers/fixtureProcesses.ts';

// Connects to the socket again and again and closes each connection at once, as a liveness probe
// does; \`byte\` also sends one byte (not a cancel) before closing. It says when its first connect
// is done, and stops once the socket is gone. A flood outpaces any accept loop: once the accept
// queue is full the system refuses the connect, which says nothing about the owner.
const connector = `
const [path, count, mode] = Deno.args;
for (let i = 0; i < Number(count); i += 1) {
  try {
    const connection = await Deno.connect({ transport: 'unix', path });
    if (mode === 'byte' || (mode === 'mixed' && i % 2 === 0)) {
      await connection.write(new Uint8Array([2]));
    }
    connection.close();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      break;
    }
    if (!(error instanceof Deno.errors.ConnectionRefused)) {
      throw error;
    }
  }
  if (i === 0) {
    console.log('started');
  }
}
`;

function connectorCommand(path: string, count: number, mode: string): Deno.Command {
  return new Deno.Command(Deno.execPath(), {
    args: ['eval', '--unstable-net', connector, path, String(count), mode],
    stdout: 'piped',
    stderr: 'piped',
  });
}

async function withSlots(work: () => Promise<void>): Promise<void> {
  const slots = await Deno.makeTempDir({ dir: testRoot, prefix: 'o-' });
  const previous = Deno.env.get('ACE_SLOTS_DIR');
  Deno.env.set('ACE_SLOTS_DIR', slots);

  try {
    await work();
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_SLOTS_DIR');
    } else {
      Deno.env.set('ACE_SLOTS_DIR', previous);
    }

    await Deno.remove(slots, { recursive: true });
  }
}

// What the owner does with a connection that says something other than cancel: it reads the byte
// and closes, so the read here ends with nothing. A connection nobody accepts never ends.
async function answeredProbe(path: string): Promise<boolean> {
  const connection = await Deno.connect({ transport: 'unix', path });
  const timer = setTimeout(() => connection.close(), 60000);

  try {
    await connection.write(new Uint8Array([2]));

    return (await connection.read(new Uint8Array(1))) === null;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);

    try {
      connection.close();
    } catch {
      /* Closed by the deadline. */
    }
  }
}

// The owner's process cannot accept while this one waits for the connector synchronously, so every
// connection is closed by its peer before the owner accepts it.
function queueClosedConnections(path: string, count: number, mode: string): void {
  const finished = connectorCommand(path, count, mode).outputSync();
  assertEquals(finished.success, true, new TextDecoder().decode(finished.stderr));
}

for (const mode of ['bare', 'byte']) {
  cleanTest(
    `an owner keeps accepting after connections closed before it accepted them (${mode})`,
    () =>
      withSlots(async () => {
        let cancels = 0;
        const notices: Notice[] = [];

        const owner = await Open.execute({
          registration: {
            project: 'acme-default',
            task: 'lint',
            cancel: () => {
              cancels += 1;
            },
            notice: (notice) => notices.push(notice),
          },
        });

        try {
          queueClosedConnections(owner.path, 10, mode);

          assertEquals(await answeredProbe(owner.path), true);
          assertEquals(cancels, 0);
          assertEquals(notices, []);
        } finally {
          await owner.close(false);
        }
      }),
  );
}

cleanTest('an owner keeps accepting through a storm of probes from several processes', () =>
  withSlots(async () => {
    let cancelled = 0;

    const owner = await Open.execute({
      registration: {
        project: 'acme-default',
        task: 'test',
        cancel: () => {
          cancelled += 1;
          owner.close(false);
        },
      },
    });

    const storm = ['bare', 'byte', 'mixed', 'bare', 'byte', 'mixed'].map((mode) => {
      const child = connectorCommand(owner.path, 300, mode).spawn();
      watchChild(child);

      return child.output();
    });

    for (const finished of await Promise.all(storm)) {
      assertEquals(finished.success, true, new TextDecoder().decode(finished.stderr));
    }

    assertEquals(await answeredProbe(owner.path), true);
    assertEquals(cancelled, 0);

    await Cancel.execute({ runs: [{ path: owner.path, task: 'test' }] });
    assertEquals(cancelled, 1);
  }),
);

// macOS refuses a connect to a live socket whose accept queue (128) is full, as it refuses one to a
// dead socket. Here the queue is full of closed probes while the owner's process is busy, and the
// owner drains it as soon as it runs again.
cleanTest('a cancel asked while the accept queue of the owner is full reaches it', () =>
  withSlots(async () => {
    let cancelled = 0;

    const owner = await Open.execute({
      registration: {
        project: 'acme-default',
        task: 'test',
        cancel: () => {
          cancelled += 1;
          owner.close(false);
        },
      },
    });

    queueClosedConnections(owner.path, 200, 'bare');
    await Cancel.execute({ runs: [{ path: owner.path, task: 'test' }] });

    assertEquals(cancelled, 1);
  }),
);

// What failed accepts look like: Deno's own errors with the system's code.
function failedAccept(code: string): Promise<never> {
  return Promise.reject(Object.assign(new Error(`accept failed (${code})`), { code }));
}

cleanTest('an accept that keeps failing is told once and the loop goes on', async () => {
  const closing = new AbortController();
  const reached: number[] = [];
  let accepts = 0;

  await acceptEach({
    listener: {
      accept: () => {
        accepts += 1;

        if (accepts === 8) {
          closing.abort();
        }

        return failedAccept('EMFILE');
      },
    },
    closing: closing.signal,
    handle: () => {},
    limit: { failures: 5, reached: (failures) => reached.push(failures) },
  });

  assertEquals(reached, [5]);
  assertEquals(accepts, 8);
});

cleanTest('peers that left before their accept never count toward the limit', async () => {
  const closing = new AbortController();
  const reached: number[] = [];
  let accepts = 0;

  await acceptEach({
    listener: {
      accept: () => {
        accepts += 1;

        if (accepts === 1000) {
          closing.abort();
        }

        return failedAccept(accepts % 2 ? 'EINVAL' : 'ECONNABORTED');
      },
    },
    closing: closing.signal,
    handle: () => {},
    limit: { failures: 5, reached: (failures) => reached.push(failures) },
  });

  assertEquals(accepts, 1000);
  assertEquals(reached, []);
});

cleanTest(
  'an accept loop without a limit goes on through failures until its listener closes',
  async () => {
    const closing = new AbortController();
    let accepts = 0;

    await acceptEach({
      listener: {
        accept: () => {
          accepts += 1;

          if (accepts === 6) {
            closing.abort();
          }

          return failedAccept('EMFILE');
        },
      },
      closing: closing.signal,
      handle: () => {},
    });

    assertEquals(accepts, 6);
  },
);
