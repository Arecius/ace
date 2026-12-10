import { assert, assertFalse, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { foregroundStart } from '@/infrastructure/process/terminal.ts';
import { testRoot } from './helpers/testRoot.ts';

// The job of a terminal run holds until it has the terminal. These leave it holding with no way to
// ever get it, the way a run does that lost its terminal or its shell: it must end by itself, and
// never start the program. A shell here is a real one, with what would hand the terminal over taken
// out, so each is started with a deadline of its own and any job it leaves is ended by its pid.
const pty =
  Deno.build.os === 'linux' &&
  new Deno.Command('/bin/sh', {
    args: ['-c', 'script --version | grep -q util-linux'],
    stdout: 'null',
    stderr: 'null',
  }).outputSync().success;

const decoder = new TextDecoder();

const delay = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

// The job gives up after five seconds; a loaded machine gets a few more.
const allowedMs = 12000;

async function holdingProject(name: string) {
  const base = join(testRoot, `derived-${name}`);

  await Deno.remove(base, { recursive: true }).catch(() => undefined);
  await Deno.mkdir(base, { recursive: true });

  const program = join(base, 'program.sh');
  const ran = join(base, 'ran');

  await Deno.writeTextFile(program, `#!/bin/sh\ntouch ${ran}\n`);
  await Deno.chmod(program, 0o755);

  return { base, program, ran, pid: join(base, 'pid'), reason: join(base, 'reason') };
}

// The shell of a run with its stderr in `reason` and what replaces handing the terminal over.
function shellText(program: string, reason: string, edits: [string, string][]): string {
  const start = foregroundStart([program])[1];

  return edits.reduce((text, [from, to]) => {
    assertStringIncludes(text, from);

    // A function, so the `$$` of the replacement stays two characters.
    return text.replace(from, () => to);
  }, `exec 2>${reason}\n${start}`);
}

async function jobPid(file: string): Promise<string> {
  const deadline = Date.now() + 5000;

  for (;;) {
    const pid = await Deno.readTextFile(file).catch(() => '');

    if (pid.endsWith('\n')) {
      return pid.trim();
    }

    assert(Date.now() < deadline, 'the job never started');
    await delay(20);
  }
}

// A process that is gone has no working folder, and neither has a zombie its parent never reaped.
const cwdOf = (pid: string) => Deno.readLink(`/proc/${pid}/cwd`).catch(() => '');

async function endsWithin(pid: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;

  while (Date.now() < deadline) {
    if (!(await cwdOf(pid))) {
      return true;
    }

    await delay(50);
  }

  return false;
}

// By its own pid, and only for as long as it is the job this test started.
async function endJob(pid: string, base: string): Promise<void> {
  if ((await cwdOf(pid)).startsWith(base)) {
    await new Deno.Command('/bin/sh', { args: ['-c', 'kill -s KILL "$0"', pid] }).output();
  }
}

async function assertGaveUp(
  { base, ran, pid, reason }: Awaited<ReturnType<typeof holdingProject>>,
  job: string,
) {
  try {
    assert(await endsWithin(job, allowedMs), `the job ${job} still holds after ${allowedMs} ms`);
    assertStringIncludes(await Deno.readTextFile(reason), 'never got the terminal');
    assertFalse(
      await Deno.stat(ran).then(
        () => true,
        () => false,
      ),
      'the program ran',
    );
  } finally {
    await endJob(job, base);
    await Deno.remove(pid).catch(() => undefined);
  }
}

Deno.test({
  name: 'a job with no terminal ends by itself with its reason and never runs the program',
  ignore: !pty,
  fn: async () => {
    const project = await holdingProject('ops-wait-no-terminal');
    const { base, program, reason, pid } = project;
    const shell = join(base, 'shell.sh');

    await Deno.writeTextFile(
      shell,
      shellText(program, reason, [
        ['exec 3>&2 2>/dev/tty', 'exec 3>&2'],
        ['fg >/dev/null', `echo "$!" > ${pid}\nwait "$!"`],
      ]),
    );

    // A session of its own, so no terminal to get.
    const child = new Deno.Command('/bin/sh', {
      args: [shell, program],
      cwd: base,
      clearEnv: true,
      env: { PATH: '/usr/bin:/bin' },
      detached: true,
      stdin: 'null',
      stdout: 'null',
      stderr: 'null',
    }).spawn();

    const job = await jobPid(pid);

    try {
      await assertGaveUp(project, job);
    } finally {
      await new Deno.Command('/bin/sh', {
        args: ['-c', 'kill -s KILL "$0" 2>/dev/null', String(child.pid)],
      }).output();

      await child.status;
    }
  },
});

Deno.test({
  name: 'a job whose parent died ends by itself with its reason and never runs the program',
  ignore: !pty,
  fn: async () => {
    const project = await holdingProject('ops-wait-dead-parent');
    const { base, program, reason, pid } = project;
    const shell = join(base, 'shell.sh');

    await Deno.writeTextFile(
      shell,
      shellText(program, reason, [['fg >/dev/null', `echo "$!" > ${pid}\nkill -s KILL "$$"`]]),
    );

    // The terminal stays, in the hands of the session's shell, and the job's parent is gone.
    const child = new Deno.Command('/bin/sh', {
      args: ['-c', 'exec script -qfc "$0" /dev/null', `/bin/sh ${shell} ${program}; sleep 20`],
      cwd: base,
      env: { SHELL: '/bin/sh' },
      stdin: 'piped',
      stdout: 'piped',
      stderr: 'null',
    }).spawn();

    const reading = child.stdout.getReader();

    const draining = (async () => {
      let output = '';

      for (let next = await reading.read(); !next.done; next = await reading.read()) {
        output += decoder.decode(next.value);
      }

      return output;
    })();

    const job = await jobPid(pid);

    try {
      await assertGaveUp(project, job);
    } finally {
      child.kill('SIGKILL');
      await child.stdin.close().catch(() => undefined);
      await draining;
      await child.status;
    }
  },
});
