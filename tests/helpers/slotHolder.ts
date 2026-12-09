import { Acquire } from '../../src/slots/operations/acquire.ts';
import { readHeld } from '../../src/slots/queries/held.ts';
import { resultOf } from './result.ts';

// A child process for the slot pool tests. It ends by itself at its deadline whatever happens.
//   hold <dir> <cpus> [ownerJson] <deadlineMs>: takes a lease, as that owner when given, prints its pid
//   and holds the lease until the deadline.
//   race <dir> <log> <holdMs> <deadlineMs>: waits for one cpu of a one-cpu pool, logs when it starts
//   waiting and what the pool holds while it holds the cpu, and releases it after holdMs.
//   lock <dir> <holdMs> <deadlineMs>: takes the pool mutex, prints its pid, lets go after holdMs.
const [mode, dir, ...rest] = Deno.args;
const deadlineMs = Number(rest.at(-1));

setTimeout(() => Deno.exit(3), deadlineMs);

if (mode === 'hold') {
  const owner = rest.length === 3 ? JSON.parse(rest[1]) : undefined;

  const lease = await resultOf(() =>
    Acquire.execute({ dir, cpus: Number(rest[0]), capacity: { cpus: 64 }, owner }),
  );

  if (!lease.success) {
    Deno.stderr.writeSync(
      new TextEncoder().encode(`${lease.errors.map(({ id }) => id).join(',')}\n`),
    );

    Deno.exit(2);
  }

  Deno.stdout.writeSync(new TextEncoder().encode(`${Deno.pid}\n`));
}

if (mode === 'race') {
  const [log, holdMs] = rest;

  const lease = await resultOf(() =>
    Acquire.execute({
      dir,
      cpus: 1,
      capacity: { cpus: 1 },
      pollMs: 1,
      onWait: () => Deno.writeTextFileSync(log, `waiting ${Deno.pid}\n`, { append: true }),
    }),
  );

  if (!lease.success) {
    Deno.stderr.writeSync(
      new TextEncoder().encode(`${lease.errors.map(({ id }) => id).join(',')}\n`),
    );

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

if (mode === 'lock') {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const mutex = await Deno.open(`${dir}/pool.lock`, { read: true, write: true, create: true });
  await mutex.lock(true);
  Deno.stdout.writeSync(new TextEncoder().encode(`${Deno.pid}\n`));
  await new Promise((resolve) => {
    setTimeout(resolve, Number(rest[0]));
  });

  mutex.close();
  Deno.exit(0);
}
