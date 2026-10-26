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

export function createProcessRunner({
  sink = { write: (bytes: Uint8Array) => Deno.stderr.write(bytes) },
}: {
  sink?: OutputSink;
} = {}): ProcessRunner {
  return {
    async run({ executable, argv, cwd, env, stdin, output, timeoutMs, signal }) {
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
          stdin: resolveStdin(stdin),
          stdout: output === 'inherit' ? 'inherit' : 'piped',
          stderr: output === 'inherit' ? 'inherit' : 'piped',
        }).spawn();

        let timedOut = false;
        let cancelled = false;
        let truncated = false;
        let escalation: number | undefined;

        const terminate = () => {
          try {
            child.kill('SIGTERM');
          } catch {
            /* Already exited. */
          }

          escalation = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* Already exited. */
            }
          }, 5000);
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

        const read = async (
          readable: ReadableStream<Uint8Array>,
          source: OutputSource,
        ): Promise<string> => {
          let tail = new Uint8Array();

          for await (const chunk of readable) {
            if (output === 'stream') {
              await sink.write(chunk, source);
            }

            const combined = new Uint8Array(tail.length + chunk.length);
            combined.set(tail);
            combined.set(chunk, tail.length);
            truncated ||= combined.length > 65536;
            tail = combined.slice(-65536);
          }

          if (output === 'stream') {
            await sink.close?.(source);
          }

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

          const [status, out, err] = await Promise.all([child.status, stdout, stderr]);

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

function resolveStdin(stdin: ProcessRequest['stdin']): 'inherit' | 'null' | 'piped' {
  if (stdin === 'inherit') {
    return 'inherit';
  }

  return stdin === 'closed' ? 'null' : 'piped';
}
