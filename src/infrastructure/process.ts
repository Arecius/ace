import { basename, resolve } from '@std/path';
import { reject } from '@/core/operation.ts';

export type ProcessRequest = {
  executable: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: 'closed' | 'inherit' | Uint8Array;
  output: 'capture' | 'stream' | 'inherit';
  // null means no deadline: the child runs until it exits or the signal cancels it.
  timeoutMs: number | null;
  signal: AbortSignal;
  // Starts the child as the leader of its own process group, for a program on the host that may
  // start others. Ending the child ends the group, and output held open by a process it left
  // running does not hold up the result.
  group?: boolean;
  // For a `group` child or a `foregroundStart` shell: when the program does not succeed, whatever
  // it left running in its group is ended too.
  endGroup?: boolean;
  // The child is the shell of `foregroundStart`, in Ace's own session. Ending it ends its job.
  foreground?: boolean;
  // Put before every line of a `stream` request's output, to tell apart children that run at once.
  linePrefix?: string;
  // A bounded opportunity to observe work already submitted before ending this child.
  beforeInterrupt?: (exited: Promise<unknown>) => Promise<void>;
  // How many bytes of each captured source are kept; past it only the end is kept and the outcome
  // is marked truncated. Reads whose output is parsed raise it, so a busy host still reads whole.
  captureBytes?: number;
  // Called only when Ace actually starts ending a live child.
  onInterrupt?: () => void;
  // Observes captured output without sending it to the user-facing stream.
  onOutput?: (bytes: Uint8Array, source: OutputSource) => void;
  // Observers have no work to finish after TERM; ordinary children retain five seconds.
  terminationGraceMs?: number;
  // A closed-stdin observer must also end when this process dies without running its handlers.
  parentBound?: boolean;
};

// Ordinary captured output keeps its last 64 KiB: enough for an error, bounded for a chatty child.
export const DefaultCaptureBytes = 65536;

// Docker reads that Ace parses (lists, inspections) are kept whole up to this size. A host with
// thousands of images prints a few hundred KiB; past this the read fails as unreadable.
export const DockerReadCaptureBytes = 64 * 1024 * 1024;

export type ProcessOutcome = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export interface ProcessRunner {
  run(request: ProcessRequest): Promise<ProcessOutcome>;
}

// Every Docker adapter uses this boundary, including injected runners. The production runner
// also enforces it by executable name, so a direct request cannot opt out of supervision.
export function runDocker(
  runner: ProcessRunner,
  request: Omit<ProcessRequest, 'executable' | 'parentBound' | 'group' | 'foreground'>,
): Promise<ProcessOutcome> {
  return runner.run({ ...request, executable: 'docker', parentBound: true, group: true });
}

// Fixed host cleanup operations belong at the process construction boundary, alongside the
// supervised Docker entrypoint. Callers supply paths, never shell source or an executable.
export async function readHostMountTable(): Promise<string | null> {
  const linux = Deno.build.os === 'linux';

  if (!linux && Deno.build.os !== 'darwin') {
    return null;
  }

  const output = await new Deno.Command('/bin/sh', {
    args: ['-c', linux ? 'exec cat /proc/self/mountinfo' : 'exec /sbin/mount'],
    env: { PATH: '/usr/bin:/bin' },
    clearEnv: true,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'null',
    signal: AbortSignal.timeout(5000),
  }).output();

  return output.success ? new TextDecoder().decode(output.stdout) : null;
}

export function repairWorktreePermissions(
  runner: ProcessRunner,
  repository: string,
  folder: string,
): Promise<ProcessOutcome> {
  return runner.run({
    executable: '/bin/sh',
    argv: ['-c', 'chmod -R u+rwx "$0"', folder],
    cwd: repository,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 60000,
    signal: new AbortController().signal,
  });
}

export function processSucceeded(outcome: ProcessOutcome): boolean {
  return outcome.exitCode === 0 && !outcome.signal && !outcome.cancelled && !outcome.timedOut;
}

export type OutputSource = 'stdout' | 'stderr';

// Where the output of a `stream` request goes; `close` follows the last chunk of a source.
export type OutputSink = {
  write(bytes: Uint8Array, source: OutputSource): Promise<unknown>;
  close?(source: OutputSource): Promise<unknown>;
};

// A sink that writes each whole line with the prefix before it. A partial line waits for its end,
// so lines of children that run at once never mix; the last one is ended when its source closes.
// Blank lines wait for the next line with text: those a step ends with are dropped, since a line
// that is only a prefix says nothing.
export function prefixLines(sink: OutputSink, prefix: string): OutputSink {
  const encoder = new TextEncoder();

  const state: Record<OutputSource, { decoder: TextDecoder; pending: string; blank: string[] }> = {
    stdout: { decoder: new TextDecoder(), pending: '', blank: [] },
    stderr: { decoder: new TextDecoder(), pending: '', blank: [] },
  };

  const writeLine = async (source: OutputSource, line: string) => {
    const current = state[source];

    if (!line.trim()) {
      current.blank.push(line);

      return;
    }

    for (const held of current.blank.splice(0)) {
      await sink.write(encoder.encode(`${prefix}${held}\n`), source);
    }

    await sink.write(encoder.encode(`${prefix}${line}\n`), source);
  };

  return {
    async write(bytes, source) {
      const current = state[source];
      const lines = (current.pending + current.decoder.decode(bytes, { stream: true })).split('\n');

      current.pending = lines.pop()!;

      for (const line of lines) {
        await writeLine(source, line);
      }
    },

    async close(source) {
      const current = state[source];
      const rest = current.pending + current.decoder.decode();

      current.pending = '';

      if (rest) {
        await writeLine(source, rest);
      }

      current.blank = [];
      await sink.close?.(source);
    },
  };
}

// How long output may stay open after a group's leader exits: long enough for the last lines of a
// finished program, and past the SIGKILL that follows the SIGTERM of an interrupted one.
const drainMs = 2000;
const interruptedDrainMs = 6000;

// Deno.kill needs an unrestricted --allow-run, so the group is signalled by the shell's own kill.
async function signalGroup(leader: number, name: 'TERM' | 'KILL'): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', 'kill -s "$1" -- "-$0" 2>/dev/null', String(leader), name],
    clearEnv: true,
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}

// Asks a group to end, then forces whatever is left of it after five seconds.
const endingGroup = (group: string) =>
  [
    `kill -s TERM -- "-${group}" 2>/dev/null`,
    `kill -s CONT -- "-${group}" 2>/dev/null`,
    'tries=0',
    `while [ "$tries" -lt 50 ] && kill -s 0 -- "-${group}" 2>/dev/null; do`,
    '  PATH=/usr/bin:/bin sleep 0.1',
    '  tries=$((tries + 1))',
    'done',
    `kill -s KILL -- "-${group}" 2>/dev/null`,
  ].join('\n');

async function endGroupOf(leader: number): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', endingGroup('$0'), String(leader)],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}

// Prints the group of the shell running this and the terminal's foreground group, from /proc where
// there is one, because `ps` is missing from slim Linux images, and from `ps` on macOS.
export const terminalGroups = [
  'if [ -r "/proc/$$/stat" ]; then',
  '  read -r pid name state parent group session tty foreground rest < "/proc/$$/stat"',
  '  echo "$group $foreground"',
  'else',
  '  echo $(PATH=/usr/bin:/bin ps -o pgid= -o tpgid= -p "$$")',
  'fi',
].join('\n');

// Whether stdin is the terminal and Ace is its foreground job. Not when Ace was started in the
// background, or under `setsid`: a shell taking the terminal then would stop, or find none.
export async function foregroundOnTerminal(
  inputIsTerminal: () => boolean = () => Deno.stdin.isTerminal(),
): Promise<boolean> {
  if (!inputIsTerminal()) {
    return false;
  }

  const { success, stdout } = await new Deno.Command('/bin/sh', {
    args: ['-c', terminalGroups],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'piped',
    stderr: 'null',
  }).output();

  const [group, foreground] = new TextDecoder().decode(stdout).trim().split(/\s+/);

  return success && group === foreground;
}

// Starts a program as the terminal's foreground job, the way an interactive shell does, because
// only a shell can hand the terminal over here: Deno has no tcsetpgrp, and a program in a session of
// its own has no terminal to open. The job has a group of its own, and Ctrl-C goes to it and not to
// Ace. Details each of which was found on a real terminal:
// - The job holds until it has the terminal, because `fg` loses the status of a job already gone.
//   It also holds until Ace has taken its group from the record, see `takeGroup`. It holds for five
//   seconds at most, so a shell that never hands it over fails with a reason.
// - Under `set -m`, bash reaches the terminal through descriptor 2 for as long as it needs it, so
//   that stays on the terminal and the job gets the real one back.
// - The job's leader outlives the program and exits by itself, because a foreground job that dies
//   of SIGINT makes bash abandon the rest of a `-c` script, trap or no trap. It also knows Ctrl-C
//   was pressed, whatever the program does about it, and says so with 130.
// - The shell records the job's group in the file named by ACE_JOB_RECORD before the job can start,
//   because nothing else knows it for sure once the leader is gone. Ace holds the file open, and
//   removes it once it has the group. The leader then writes `finished` there when the program ended
//   by itself, so a program's own 130 is told from a cancelled one. Both write through a descriptor
//   opened before the job started, and Ace reads through its own, so nothing a task puts at the path
//   later is written or read. A program can still forge that word through the leader's descriptor
//   in /proc, and that changes only how its own end is reported: the file names no group any more.
// - Their variables are `ace_` ones, unset first: a project's own variable of any other name reaches
//   the program as it was, and none steers these shells. What bash takes for its own at start is
//   kept from them, see `jobEnvironment`, and put back here, last, with `env`: bash could not export
//   SHELLOPTS and BASHOPTS. `nice` stands in front of a program with = in its name, which `env`
//   would take for one more variable.
export function foregroundStart(command: string[]): string[] {
  const job = [
    'trap "ace_cut=1" INT',
    'ace_tries=0',
    `until [ ! -e "$0" ] && [ "$(${terminalGroups})" = "$$ $$" ]; do`,
    '  ace_tries=$((ace_tries + 1))',
    '  if [ "$ace_tries" -ge 250 ]; then',
    '    echo "ace: the task never got the terminal" >&2',
    '    exit 125',
    '  fi',
    '  PATH=/usr/bin:/bin sleep 0.02',
    'done',
    '(',
    '  ace_kept=$ACE_KEPT_COUNT',
    '  unset ACE_KEPT_COUNT',
    '  case "$ace_kept" in',
    '    ""|0) exec "$@" ;;',
    '  esac',
    '  case "$1" in',
    '    *=*) set -- /usr/bin/nice -n 0 "$@" ;;',
    '  esac',
    '  while [ "$ace_kept" -gt 0 ]; do',
    '    eval "set -- \\"\\$ACE_KEPT_$ace_kept\\" \\"\\$@\\""',
    '    unset "ACE_KEPT_$ace_kept"',
    '    ace_kept=$((ace_kept - 1))',
    '  done',
    '  exec /usr/bin/env "$@"',
    ') 4>&-',
    'ace_status=$?',
    '[ -z "$ace_cut" ] || exit 130',
    'echo finished 2>/dev/null >&4',
    'exit "$ace_status"',
  ].join('\n');

  const shell = [
    'unset ace_cut ace_tries ace_status ace_stopped ace_job ace_kept ace_record',
    'ace_record=$ACE_JOB_RECORD',
    'unset ACE_JOB_RECORD',
    'if [ -n "$ace_record" ]; then exec 4>>"$ace_record"; else exec 4>/dev/null; fi',
    'exec 3>&2 2>/dev/tty',
    "trap 'ace_stopped=1' TERM",
    'set -m',
    `/bin/sh -c '${job}' "$ace_record" "$@" 2>&3 3>&- &`,
    'ace_job=$!',
    'echo "$ace_job" 2>/dev/null >&4',
    'exec 4>&-',
    'ace_status=125',
    'if [ -z "$ace_stopped" ]; then',
    '  fg >/dev/null',
    '  ace_status=$?',
    'fi',
    'set +m',
    'exec 2>&3 3>&-',
    'if [ "$ace_status" -ne 0 ] || [ -n "$ace_stopped" ]; then',
    endingGroup('$ace_job'),
    'fi',
    'exit "$ace_status"',
  ].join('\n');

  return ['-c', shell, 'ace', ...command];
}

// Bash takes these for its own at start: it follows the first two, runs the functions in place of
// its commands, and hands IFS and POSIXLY_CORRECT on changed. None may reach a shell around a task.
const shellOwned = /^(SHELLOPTS|BASHOPTS|IFS|POSIXLY_CORRECT|BASH_FUNC_.*)$/;

// The environment of a `foregroundStart` shell. What the shells must not see stays in `ACE_KEPT_<n>`
// variables, as `name=value`, for the job to put back.
function jobEnvironment(env: Record<string, string>, record: string): Record<string, string> {
  const entries = Object.entries(env);
  const kept = entries.filter(([key]) => shellOwned.test(key));

  return {
    ...Object.fromEntries(entries.filter(([key]) => !shellOwned.test(key))),
    ...Object.fromEntries(
      kept.map(([key, value], index) => [`ACE_KEPT_${index + 1}`, `${key}=${value}`]),
    ),
    ACE_KEPT_COUNT: String(kept.length),
    ACE_JOB_RECORD: record,
  };
}

// Signals the group given in $2 and the shell in $0, so that it ends the rest of the group whatever
// the job's own exit says. The shell gets CONT too, since a task can stop it, and KILL on the last
// round. Only a real group is signalled: `kill -1` is every process, and this script's group is
// Ace's, which is also the shell's but for the time it leads one under `set -m`. An empty $0 is a
// shell already gone, whose pid may belong to another process by now.
export const jobSignal = [
  'read -r own terminal <<END',
  `$(${terminalGroups})`,
  'END',
  'case "$2" in',
  '  ""|0*|1|*[!0-9]*|"$own"|"$0") ;;',
  '  *)',
  '    if [ -n "$own" ]; then',
  '      kill -s "$1" -- "-$2" 2>/dev/null',
  '      kill -s CONT -- "-$2" 2>/dev/null',
  '    fi',
  '    ;;',
  'esac',
  '[ -n "$0" ] || exit 0',
  'kill -s "$1" "$0" 2>/dev/null',
  'kill -s CONT "$0" 2>/dev/null',
].join('\n');

// The job's group, ended the way the shell would have: for a shell that died of a signal before it
// could. The same groups as in `jobSignal` are never signalled.
const endingJob = [
  'read -r own terminal <<END',
  `$(${terminalGroups})`,
  'END',
  'case "$0" in',
  '  ""|0*|1|*[!0-9]*|"$own") exit 0 ;;',
  'esac',
  endingGroup('$0'),
].join('\n');

async function endJob(job: string): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', endingJob, job],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}

// What the shells wrote to the record, read through Ace's own descriptor and never through the
// path, which a task can replace with a FIFO that would wait for a writer.
async function readRecord(held: Deno.FsFile): Promise<string> {
  const buffer = new Uint8Array(4096);
  let length = 0;

  await held.seek(0, Deno.SeekMode.Start);

  while (length < buffer.length) {
    const count = await held.read(buffer.subarray(length));

    if (count === null) {
      break;
    }

    length += count;
  }

  return new TextDecoder().decode(buffer.subarray(0, length));
}

// The record of a job goes here. Named by Ace rather than left to Deno, so a refusal names the
// folder that was used and an empty TMPDIR means what it does everywhere else.
const recordFolder = () => resolve(Deno.env.get('TMPDIR') || '/tmp');

const makeRecord = () => Deno.makeTempFile({ dir: recordFolder(), prefix: 'ace-job-' });

// The folder, when a terminal task could not keep a record there.
export async function unusableRecordFolder(): Promise<string | null> {
  try {
    await Deno.remove(await makeRecord());

    return null;
  } catch {
    return recordFolder();
  }
}

// Reads the job's group, once, while the job holds: its program has not started, so nothing of the
// task has run yet, and whatever a task does to the path later is not read as a group. Removing the
// file is what lets the job go on. A shell gone before it wrote the group leaves none.
async function takeGroup(
  record: string,
  held: Deno.FsFile,
  shellGone: () => boolean,
): Promise<string> {
  // One last read once the shell is gone: it may have written the group just before it went.
  for (let last = false; !last; ) {
    last = shellGone();

    const text = await readRecord(held);

    if (text.endsWith('\n')) {
      await Deno.remove(record).catch(() => undefined);

      return text.trim();
    }

    if (!last) {
      await new Promise((done) => {
        setTimeout(done, 5);
      });
    }
  }

  return '';
}

async function signalJob(shell: string, job: string, name: 'TERM' | 'KILL'): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', jobSignal, shell, name, job],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}

// A named lifetime pipe leaves stdin itself available for native inheritance. Only Ace holds
// its writer; the supervisor opens only a reader. No /dev or /proc access is needed under the
// compiled binary's scoped permissions.
async function lifetimePipe() {
  const folder = await Deno.makeTempDir({ dir: recordFolder(), prefix: 'ace-pipe-' });
  const path = resolve(folder, 'owner');
  let held: Deno.FsFile | undefined;

  try {
    const made = await new Deno.Command('/bin/sh', {
      args: ['-c', 'PATH=/usr/bin:/bin mkfifo -m 600 "$1"', 'app', path],
      stdin: 'null',
      stdout: 'null',
      stderr: 'null',
    }).output();

    if (!made.success) {
      throw new Error('lifetime_pipe_unavailable');
    }

    // Opening both ends never blocks; no descriptor of this file is inherited by a child.
    held = await Deno.open(path, { read: true, write: true });
  } catch (error) {
    await Deno.remove(folder, { recursive: true });
    throw error;
  }

  return {
    path,
    async write(bytes: Uint8Array) {
      const writer = held;

      if (writer) {
        for (let offset = 0; offset < bytes.length; ) {
          offset += await writer.write(bytes.subarray(offset));
        }
      }
    },
    async close() {
      held?.close();
      held = undefined;
    },
    remove: () => Deno.remove(folder, { recursive: true }),
  };
}

// The shell of the Docker supervisor. It needs job control without a terminal, so that the client
// has a group to end, and a background job that keeps its standard input. macOS's /bin/sh is bash
// in POSIX mode and gives both. Linux's is often dash, which turns `set -m` off without a terminal,
// gives a background job /dev/null and prints nothing for `$(jobs -p)`; so Linux runs bash, in the
// same mode, which also keeps it from reading BASH_ENV.
const supervisorShell = Deno.build.os === 'linux' ? ['/bin/bash', '--posix'] : ['/bin/sh'];

// Keep even an immediately exiting client alive until fg has assigned its job the terminal.
const supervisedTerminal = [
  'trap - INT HUP',
  'ace_tries=0',
  `until [ "$(${terminalGroups})" = "$$ $$" ]; do`,
  '  ace_tries=$((ace_tries + 1))',
  '  if [ "$ace_tries" -ge 250 ]; then',
  '    echo "ace: the Docker client never got the terminal" >&2',
  '    exit 125',
  '  fi',
  '  PATH=/usr/bin:/bin sleep 0.02',
  'done',
  'exec "$@"',
].join('\n');

// Only Ace holds the lifetime pipe's writer. EOF includes SIGKILL of Ace. Monitor mode
// puts the Docker client (and plugins) in a separate group. Terminal input comes from its
// original device, while fg gives that group the terminal; the lifetime pipe stays separate.
// The pipe guard ends the group itself: bash defers traps while fg waits for a terminal client.
const supervisedStart = [
  'trap "" INT HUP',
  'ace_mode=$1',
  'ace_input=$2',
  'ace_grace=$3',
  'ace_lifetime=$4',
  'shift 4',
  // The shell's own reports (a job's `child setpgid … Operation not permitted`, which macOS gives
  // when the shell and the job set the group at the same moment, or a job's `Killed`) are printed
  // on descriptor 2 before the job's redirections apply, so the program's standard error is kept on
  // 3 for it. A terminal job keeps descriptor 2: bash reaches the terminal through it.
  'if [ "$ace_mode" != terminal ]; then exec 3>&2 2>/dev/null; fi',
  'set -m',
  'case "$ace_mode" in',
  '  bytes) { printf "%s" "$ace_input"; IFS= read -r ace_line; } <&0 | "$@" 2>&3 3>&- & ;;',
  `  terminal) ${supervisorShell.join(' ')} -c ${shellQuote(supervisedTerminal)} ace-terminal "$@" <"$ace_input" & ;;`,
  '  native) "$@" <&0 2>&3 3>&- & ;;',
  '  *) "$@" </dev/null 2>&3 3>&- & ;;',
  'esac',
  'ace_child=$!',
  'ace_group=$(jobs -p)',
  'ace_owner=$$',
  'ace_ending=',
  'ace_end() {',
  '  ace_ending=1',
  '  kill -s TERM -- "-$ace_group" 2>/dev/null',
  '  kill -s CONT -- "-$ace_group" 2>/dev/null',
  '  ace_tries=0',
  '  while [ "$ace_tries" -lt "$ace_grace" ] && kill -s 0 -- "-$ace_group" 2>/dev/null; do',
  '    PATH=/usr/bin:/bin sleep 0.1',
  '    ace_tries=$((ace_tries + 1))',
  '  done',
  '  kill -s KILL -- "-$ace_group" 2>/dev/null',
  '}',
  'ace_die() { ace_grace=0; ace_end; }',
  'trap ace_end USR1 TERM',
  'trap ace_die HUP USR2',
  '(',
  '  if [ -n "$ace_lifetime" ]; then',
  '    exec 0<"$ace_lifetime"',
  '    echo ready >"$ace_lifetime.ready"',
  '  fi',
  '  if IFS= read -r ace_line; then',
  '    ace_end',
  '  else',
  '    kill -s USR2 "$ace_owner" 2>/dev/null',
  '    ace_die',
  '  fi',
  ') <&0 &',
  'ace_guard=$!',
  // If Ace died before the FIFO reader opened, end both owned jobs on a startup deadline.
  'ace_tries=0',
  'while [ -n "$ace_lifetime" ] && [ ! -e "$ace_lifetime.ready" ]; do',
  '  ace_tries=$((ace_tries + 1))',
  '  if [ "$ace_tries" -ge 100 ]; then',
  '    ace_die',
  '    kill -s KILL "$ace_guard" 2>/dev/null',
  '    wait "$ace_guard" 2>/dev/null',
  '    wait "$ace_child" 2>/dev/null',
  '    exit 125',
  '  fi',
  '  PATH=/usr/bin:/bin sleep 0.01',
  'done',
  // Under `set -m` bash reports a finished job on the standard error of `wait` (`[1]-  Done …`),
  // which would land in the program's own output.
  'if [ "$ace_mode" = terminal ]; then fg %1 >/dev/null; else wait "$ace_child" 2>/dev/null; fi',
  'ace_status=$?',
  '[ -z "$ace_ending" ] || wait "$ace_child" 2>/dev/null',
  'kill -s KILL "$ace_guard" 2>/dev/null',
  'wait "$ace_guard" 2>/dev/null',
  // A client may exit before a plugin or input writer. End and reap the rest of its job too.
  'ace_end',
  'wait',
  'exit "$ace_status"',
].join('\n');

export function createProcessRunner({
  sink: baseSink = { write: (bytes: Uint8Array) => Deno.stderr.write(bytes) },
}: {
  sink?: OutputSink;
} = {}): ProcessRunner {
  return {
    async run({
      executable,
      argv,
      cwd,
      env,
      stdin,
      output,
      timeoutMs,
      signal,
      group: requestedGroup = false,
      endGroup = false,
      foreground = false,
      linePrefix,
      beforeInterrupt,
      onInterrupt,
      onOutput,
      terminationGraceMs = 5000,
      parentBound: requestedParentBound = false,
      captureBytes = DefaultCaptureBytes,
    }) {
      const docker = basename(executable) === 'docker';
      const parentBound = docker || requestedParentBound;
      const group = docker || requestedGroup;

      const sink = linePrefix === undefined ? baseSink : prefixLines(baseSink, linePrefix);

      if (signal.aborted) {
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          cancelled: true,
          stdout: '',
          stderr: '',
          truncated: false,
        };
      }

      // Lives as long as the shell: the group it holds is only of use to whoever started the job.
      let record = '';
      let held: Deno.FsFile | undefined;
      let pipe: Awaited<ReturnType<typeof lifetimePipe>> | undefined;

      try {
        record = foreground ? await makeRecord() : '';
        held = foreground ? await Deno.open(record, { read: true }) : undefined;

        let terminal = '';

        if (parentBound && stdin === 'inherit') {
          const tty = await new Deno.Command('/bin/sh', {
            args: ['-c', 'PATH=/usr/bin:/bin tty'],
            stdin: 'inherit',
            stdout: 'piped',
            stderr: 'null',
          }).output();

          if (tty.success) {
            terminal = new TextDecoder().decode(tty.stdout).trim();
          } else {
            pipe = await lifetimePipe();
          }
        }

        const inputMode = terminal ? 'terminal' : 'closed';
        const supervisedInputMode = pipe ? 'native' : inputMode;

        const [supervisor, ...supervisorFlags] = supervisorShell;

        const child = new Deno.Command(parentBound ? supervisor : executable, {
          args: parentBound
            ? [
                ...supervisorFlags,
                '-c',
                supervisedStart,
                'app-observer',
                stdin instanceof Uint8Array ? 'bytes' : supervisedInputMode,
                stdin instanceof Uint8Array ? new TextDecoder().decode(stdin) : terminal,
                String(Math.ceil(terminationGraceMs / 100)),
                pipe?.path ?? '',
                executable,
                ...argv,
              ]
            : argv,
          cwd,
          env: foreground ? jobEnvironment(env, record) : env,
          clearEnv: true,
          detached: group && !parentBound,
          stdin: parentBound && !pipe ? 'piped' : resolveStdin(stdin),
          stdout: output === 'inherit' ? 'inherit' : 'piped',
          stderr: output === 'inherit' ? 'inherit' : 'piped',
        }).spawn();

        const lifetime = pipe ?? (parentBound ? child.stdin.getWriter() : undefined);

        let timedOut = false;
        let cancelled = false;
        let truncated = false;
        let escalation: number | undefined;
        let shellGone = false;
        let job = '';

        // Kept here, and the only group a foreground job's signals ever go to.
        const taking = held
          ? takeGroup(record, held, () => shellGone).then((taken) => {
              job = taken;
            })
          : Promise.resolve();

        const send = async (name: 'TERM' | 'KILL') => {
          if (lifetime) {
            // An explicit stop keeps the normal TERM grace. Bare EOF means Ace died and the
            // supervisor must force the group immediately, even on a terminal.
            await lifetime.write(new TextEncoder().encode('stop\n')).catch(() => undefined);
            await lifetime.close().catch(() => undefined);

            return;
          }

          if (foreground) {
            await signalJob(shellGone ? '' : String(child.pid), job, name);

            return;
          }

          if (group) {
            await signalGroup(child.pid, name);

            return;
          }

          try {
            child.kill(`SIG${name}`);
          } catch {
            /* Already exited. */
          }
        };

        let ending: Promise<void> | undefined;

        const terminate = () => {
          ending ??= (async () => {
            await beforeInterrupt?.(child.status);

            if (shellGone) {
              return;
            }

            onInterrupt?.();
            await send('TERM');

            if (!parentBound) {
              escalation = setTimeout(() => send('KILL'), terminationGraceMs);
            }
          })();
        };

        const abort = () => {
          cancelled = true;
          terminate();
        };

        signal.addEventListener('abort', abort, { once: true });

        // Cancellation may arrive while the terminal or lifetime channel is being prepared.
        if (signal.aborted) {
          abort();
        }

        const timer =
          timeoutMs === null
            ? undefined
            : setTimeout(() => {
                timedOut = true;
                terminate();
              }, timeoutMs);

        const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

        const read = async (
          readable: ReadableStream<Uint8Array>,
          source: OutputSource,
        ): Promise<string> => {
          const reader = readable.getReader();
          // Chunks are kept as they come and joined once, so a large limit stays linear.
          const kept: Uint8Array[] = [];
          let keptBytes = 0;
          let delivering = output === 'stream';

          // Output that cannot be delivered is dropped. The pipe is still read to its end, so the
          // child never blocks on it and the result is the child's own.
          const deliver = async (write: () => Promise<unknown> | undefined) => {
            try {
              await (delivering ? write() : undefined);
            } catch {
              delivering = false;
            }
          };

          readers.push(reader);

          for await (const chunk of chunks(reader)) {
            onOutput?.(chunk, source);
            await deliver(() => sink.write(chunk, source));

            kept.push(chunk);
            keptBytes += chunk.length;

            while (keptBytes > captureBytes) {
              truncated = true;
              const excess = keptBytes - captureBytes;
              const first = kept[0];

              if (first.length <= excess) {
                kept.shift();
                keptBytes -= first.length;
              } else {
                kept[0] = first.slice(excess);
                keptBytes -= excess;
              }
            }
          }

          await deliver(() => sink.close?.(source));

          const tail = new Uint8Array(keptBytes);
          let offset = 0;

          for (const part of kept) {
            tail.set(part, offset);
            offset += part.length;
          }

          return new TextDecoder().decode(tail);
        };

        try {
          const stdout = output === 'inherit' ? Promise.resolve('') : read(child.stdout, 'stdout');
          const stderr = output === 'inherit' ? Promise.resolve('') : read(child.stderr, 'stderr');

          if (stdin instanceof Uint8Array && !lifetime) {
            const writer = child.stdin.getWriter();
            await writer.write(stdin);
            await writer.close();
          }

          const reading = Promise.all([stdout, stderr]);
          const status = await child.status;

          shellGone = true;
          await ending;
          await taking;

          // The leader is gone: stop the clock, and let anything it left running keep the pipes
          // only for a moment. A cancelled reader ends its read, so `reading` still settles.
          if (group || foreground) {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);

            const interrupted = timedOut || cancelled;

            // A foreground shell has done this itself, unless a signal ended it first.
            if (group && endGroup && (interrupted || !status.success)) {
              await endGroupOf(child.pid);
            }

            if (foreground && status.signal) {
              await endJob(job);
            }

            const expiry = setTimeout(
              () => readers.forEach((reader) => reader.cancel()),
              interrupted ? interruptedDrainMs : drainMs,
            );

            await reading.finally(() => clearTimeout(expiry));

            if (interrupted && group) {
              await send('KILL');
            }
          }

          // On a terminal Ctrl-C and a closed terminal reach the job and not Ace: they end it with
          // one of these, and only a program that ended by itself leaves word that it did.
          if (held && (status.code === 129 || status.code === 130)) {
            cancelled ||= !(await readRecord(held)).includes('finished');
          }

          const [out, err] = await reading;

          return {
            exitCode: status.signal ? null : status.code,
            signal: status.signal,
            timedOut,
            cancelled,
            stdout: out,
            stderr: err,
            truncated,
          };
        } finally {
          await lifetime?.close().catch(() => undefined);

          if (lifetime && 'releaseLock' in lifetime) {
            lifetime.releaseLock();
          }

          clearTimeout(timer);
          clearTimeout(escalation);
          signal.removeEventListener('abort', abort);
        }
      } catch (error) {
        return reject(
          error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
            ? 'permission_required'
            : 'process_unavailable',
        );
      } finally {
        await pipe?.close();
        await pipe?.remove();
        held?.close();

        if (record) {
          await Deno.remove(record).catch(() => undefined);
        }
      }
    },
  };
}

// A word as a POSIX shell reads it: as it is when it is safe, quoted when it is not.
export function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function hostEnvironment(): Record<string, string> {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'TMPDIR',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'SSH_AUTH_SOCK',
  ];

  return Object.fromEntries(
    allowed.flatMap((key) => {
      const value = Deno.env.get(key);

      return value === undefined ? [] : [[key, value]];
    }),
  );
}

async function* chunks(reader: ReadableStreamDefaultReader<Uint8Array>) {
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    yield next.value;
  }
}

function resolveStdin(stdin: ProcessRequest['stdin']): 'inherit' | 'null' | 'piped' {
  if (stdin === 'inherit') {
    return 'inherit';
  }

  return stdin === 'closed' ? 'null' : 'piped';
}
