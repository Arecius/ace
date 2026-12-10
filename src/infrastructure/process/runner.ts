import { basename } from '@std/path';
import { reject } from '@/core/operation.ts';
import {
  drainMs,
  endGroupOf,
  interruptedDrainMs,
  signalGroup,
} from '@/infrastructure/process/groups.ts';
import {
  chunks,
  type OutputSink,
  type OutputSource,
  prefixLines,
} from '@/infrastructure/process/output.ts';
import {
  DefaultCaptureBytes,
  type ProcessRunner,
  resolveStdin,
} from '@/infrastructure/process/request.ts';
import {
  lifetimePipe,
  supervisedStart,
  supervisorShell,
} from '@/infrastructure/process/supervisor.ts';
import {
  endJob,
  jobEnvironment,
  makeRecord,
  readRecord,
  signalJob,
  takeGroup,
} from '@/infrastructure/process/terminal.ts';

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
