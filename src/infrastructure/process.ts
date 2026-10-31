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

export function createProcessRunner({
  sink = { write: (bytes: Uint8Array) => Deno.stderr.write(bytes) },
}: {
  sink?: OutputSink;
} = {}): ProcessRunner {
  return {
    async run({ executable, argv, cwd, env, stdin, output, timeoutMs, signal, group = false }) {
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

      try {
        const child = new Deno.Command(executable, {
          args: argv,
          cwd,
          env,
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
          if (group) {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);

            const interrupted = timedOut || cancelled;

            const expiry = setTimeout(
              () => readers.forEach((reader) => reader.cancel()),
              interrupted ? interruptedDrainMs : drainMs,
            );

            await reading.finally(() => clearTimeout(expiry));

            if (interrupted) {
              await send('KILL');
            }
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
