import { acquireSlots, readHeld } from '../../src/tasks/slot-pool.ts';

// A child process for the slot pool tests. It ends by itself at its deadline whatever happens.
//   hold <dir> <cpus> <deadlineMs>: takes a lease, prints its pid and holds the lease until the deadline.
//   race <dir> <log> <holdMs> <deadlineMs>: waits for one cpu of a one-cpu pool, logs when it starts
//   waiting and what the pool holds while it holds the cpu, and releases it after holdMs.
const [mode, dir, ...rest] = Deno.args;
const deadlineMs = Number(rest.at(-1));

setTimeout(() => Deno.exit(3), deadlineMs);

if (mode === 'hold') {
  const lease = await acquireSlots(dir, { cpus: Number(rest[0]), capacity: { cpus: 64 } });

  if (!lease.success) {
    Deno.stderr.writeSync(new TextEncoder().encode(`${lease.errors.join(',')}\n`));
    Deno.exit(2);
  }

  Deno.stdout.writeSync(new TextEncoder().encode(`${Deno.pid}\n`));
}

if (mode === 'race') {
  const [log, holdMs] = rest;

  const lease = await acquireSlots(dir, {
    cpus: 1,
    capacity: { cpus: 1 },
    pollMs: 1,
    onWait: () => Deno.writeTextFileSync(log, `waiting ${Deno.pid}\n`, { append: true }),
  });

  if (!lease.success) {
    Deno.stderr.writeSync(new TextEncoder().encode(`${lease.errors.join(',')}\n`));
    Deno.exit(2);
  }

  const started = Date.now();
  const held = await readHeld(dir);
  await new Promise((resolve) => {
    setTimeout(resolve, Number(holdMs));
  });

  const ended = Date.now();
  await Deno.writeTextFile(log, `held ${started} ${ended} ${held.cpus}\n`, { append: true });
  await lease.data.release();
  Deno.exit(0);
}
