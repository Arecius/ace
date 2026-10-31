import { fail, type OperationResult, succeed } from '@/core/operation.ts';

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
};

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
  run(request: ProcessRequest): Promise<OperationResult<ProcessOutcome>>;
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

// Starts a program as the terminal's foreground job, the way an interactive shell does, because
// only a shell can hand the terminal over here: Deno has no tcsetpgrp, and a program in a session of
// its own has no terminal to open. The job has a group of its own, and Ctrl-C goes to it and not to
// Ace. Details each of which was found on a real terminal:
// - The job holds until it has the terminal, because `fg` loses the status of a job already gone.
//   It holds for five seconds at most, so a shell that never hands it over fails with a reason.
// - Under `set -m`, bash reaches the terminal through descriptor 2 for as long as it needs it, so
//   that stays on the terminal and the job gets the real one back.
// - The job's leader outlives the program and exits by itself, because a foreground job that dies
//   of SIGINT makes bash abandon the rest of a `-c` script, trap or no trap. It also knows Ctrl-C
//   was pressed, whatever the program does about it, and says so with 130.
// - The shell records the job's group in the file named by ACE_JOB_RECORD before the job can start,
//   because nothing else knows it for sure once the leader is gone, and the leader adds `finished`
//   when the program ended by itself, so a program's own 130 is told from a cancelled one.
// - Their variables are `ace_` ones, unset first: a project's own variable of any other name reaches
//   the program as it was, and none steers these shells.
export function foregroundStart(command: string[]): string[] {
  const job = [
    'trap "ace_cut=1" INT',
    'ace_tries=0',
    `until [ "$(${terminalGroups})" = "$$ $$" ]; do`,
    '  ace_tries=$((ace_tries + 1))',
    '  if [ "$ace_tries" -ge 250 ]; then',
    '    echo "ace: the task never got the terminal" >&2',
    '    exit 125',
    '  fi',
    '  PATH=/usr/bin:/bin sleep 0.02',
    'done',
    '(exec "$@")',
    'ace_status=$?',
    '[ -z "$ace_cut" ] || exit 130',
    'echo finished 2>/dev/null >> "$0"',
    'exit "$ace_status"',
  ].join('\n');

  const shell = [
    'unset ace_cut ace_tries ace_status ace_stopped ace_job ace_record',
    'ace_record=/dev/null',
    '[ -z "$ACE_JOB_RECORD" ] || ace_record=$ACE_JOB_RECORD',
    'unset ACE_JOB_RECORD',
    'exec 3>&2 2>/dev/tty',
    "trap 'ace_stopped=1' TERM",
    'set -m',
    `/bin/sh -c '${job}' "$ace_record" "$@" 2>&3 3>&- &`,
    'ace_job=$!',
    'echo "$ace_job" 2>/dev/null >> "$ace_record"',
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

// Signals the group recorded in $2 and tells the shell in $0, so that it ends the rest of the group
// whatever the job's own exit says. Only a real group is signalled: `kill -1` is every process, and
// this script's group is Ace's, which is also the shell's but for the time it leads one under `set -m`.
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
  'kill -s TERM "$0" 2>/dev/null',
].join('\n');

const readRecord = (record: string) => Deno.readTextFile(record).catch(() => '');

async function signalJob(shell: number, record: string, name: 'TERM' | 'KILL'): Promise<void> {
  const [job] = (await readRecord(record)).split('\n');

  await new Deno.Command('/bin/sh', {
    args: ['-c', jobSignal, String(shell), name, job],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();
}

export function createProcessRunner({
  sink = { write: (bytes: Uint8Array) => Deno.stderr.write(bytes) },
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
      group = false,
      endGroup = false,
      foreground = false,
    }) {
      if (signal.aborted) {
        return succeed({
          exitCode: null,
          signal: null,
          timedOut: false,
          cancelled: true,
          stdout: '',
          stderr: '',
          truncated: false,
        });
      }

      // Lives as long as the shell: the group it holds is only of use to whoever started the job.
      let record = '';

      try {
        record = foreground ? await Deno.makeTempFile({ prefix: 'ace-job-' }) : '';

        const child = new Deno.Command(executable, {
          args: argv,
          cwd,
          env: foreground ? { ...env, ACE_JOB_RECORD: record } : env,
          clearEnv: true,
          detached: group,
          stdin: resolveStdin(stdin),
          stdout: output === 'inherit' ? 'inherit' : 'piped',
          stderr: output === 'inherit' ? 'inherit' : 'piped',
        }).spawn();

        let timedOut = false;
        let cancelled = false;
        let truncated = false;
        let escalation: number | undefined;

        const send = async (name: 'TERM' | 'KILL') => {
          if (foreground) {
            await signalJob(child.pid, record, name);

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

        const terminate = () => {
          send('TERM');
          escalation = setTimeout(() => send('KILL'), 5000);
        };

        const abort = () => {
          cancelled = true;
          terminate();
        };

        signal.addEventListener('abort', abort, { once: true });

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
          let tail = new Uint8Array();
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
            await deliver(() => sink.write(chunk, source));

            const combined = new Uint8Array(tail.length + chunk.length);
            combined.set(tail);
            combined.set(chunk, tail.length);
            truncated ||= combined.length > 65536;
            tail = combined.slice(-65536);
          }

          await deliver(() => sink.close?.(source));

          return new TextDecoder().decode(tail);
        };

        try {
          const stdout = output === 'inherit' ? Promise.resolve('') : read(child.stdout, 'stdout');
          const stderr = output === 'inherit' ? Promise.resolve('') : read(child.stderr, 'stderr');

          if (stdin instanceof Uint8Array) {
            const writer = child.stdin.getWriter();
            await writer.write(stdin);
            await writer.close();
          }

          const reading = Promise.all([stdout, stderr]);
          const status = await child.status;

          // The leader is gone: stop the clock, and let anything it left running keep the pipes
          // only for a moment. A cancelled reader ends its read, so `reading` still settles.
          if (group || foreground) {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);

            const interrupted = timedOut || cancelled;

            // A foreground shell has done this itself.
            if (group && endGroup && (interrupted || !status.success)) {
              await endGroupOf(child.pid);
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
          if (foreground && (status.code === 129 || status.code === 130)) {
            cancelled ||= !(await readRecord(record)).includes('finished');
          }

          const [out, err] = await reading;

          return succeed({
            exitCode: status.signal ? null : status.code,
            signal: status.signal,
            timedOut,
            cancelled,
            stdout: out,
            stderr: err,
            truncated,
          });
        } finally {
          clearTimeout(timer);
          clearTimeout(escalation);
          signal.removeEventListener('abort', abort);
        }
      } catch (error) {
        return fail(
          error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
            ? 'permission_required'
            : 'process_unavailable',
        );
      } finally {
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
