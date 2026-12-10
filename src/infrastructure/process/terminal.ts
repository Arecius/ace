import { resolve } from '@std/path';
import { endingGroup } from '@/infrastructure/process/groups.ts';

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
export function jobEnvironment(
  env: Record<string, string>,
  record: string,
): Record<string, string> {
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

export async function endJob(job: string): Promise<void> {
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
export async function readRecord(held: Deno.FsFile): Promise<string> {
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
export const recordFolder = () => resolve(Deno.env.get('TMPDIR') || '/tmp');

export const makeRecord = () => Deno.makeTempFile({ dir: recordFolder(), prefix: 'ace-job-' });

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
export async function takeGroup(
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

export async function signalJob(shell: string, job: string, name: 'TERM' | 'KILL'): Promise<void> {
  await new Deno.Command('/bin/sh', {
    args: ['-c', jobSignal, shell, name, job],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}
