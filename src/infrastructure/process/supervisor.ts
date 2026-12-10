import { resolve } from '@std/path';
import {
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
  shellQuote,
} from '@/infrastructure/process/request.ts';
import { recordFolder, terminalGroups } from '@/infrastructure/process/terminal.ts';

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

// A named lifetime pipe leaves stdin itself available for native inheritance. Only Ace holds
// its writer; the supervisor opens only a reader. No /dev or /proc access is needed under the
// compiled binary's scoped permissions.
export async function lifetimePipe() {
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
export const supervisorShell = Deno.build.os === 'linux' ? ['/bin/bash', '--posix'] : ['/bin/sh'];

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
export const supervisedStart = [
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
