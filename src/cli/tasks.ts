import type { NoticeSink } from '@/core/notice.ts';
import { type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import { Exec } from '@/tasks/operations/exec.ts';
import { newRunCounters } from '@/tasks/lib/runState.ts';
import { addNotes, Run } from '@/tasks/operations/run.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Arguments } from './arguments.ts';

type TaskCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

type RunTaskCommand = TaskCommand & {
  task: string;
  cleanupTimeoutMs?: number;
  // Aborted by a second signal, which gives up the shard teardowns a cancel still runs.
  abandon: AbortSignal;
  notice: NoticeSink;
};

// ACE_NO_WAIT=1 (or any value but empty, 0 or false) is --no-wait for every run of the shell.
function noWaitFromEnvironment(): boolean {
  const value = (Deno.env.get('ACE_NO_WAIT') ?? '').trim().toLowerCase();

  return value !== '' && value !== '0' && value !== 'false';
}

// An ad-hoc exec is user-driven, so it gets the longest timeout a declared task may have.
const execTimeoutMs = 86400 * 1000;

export async function runTask(command: RunTaskCommand): Promise<OperationResult<unknown>> {
  const { input, task, context, trace, runner, signal, abandon, notice, cleanupTimeoutMs } =
    command;

  const cancellation = new AbortController();
  const ending = AbortSignal.any([signal, cancellation.signal]);
  const compose = createCompose({ runner, signal: ending });

  const inspection = createDockerInspection({
    docker: createDocker({ runner, signal: ending }),
    signal: ending,
  });

  // Cleanup must still run after the caller's signal aborts the task.
  const cleanupDocker = createDocker({ runner, signal: new AbortController().signal });
  const teardownCompose = createCompose({ runner, signal: abandon });

  const teardownInspection = createDockerInspection({
    docker: createDocker({ runner, signal: abandon }),
    signal: abandon,
  });

  // Read only when the task runs in shards: finding the pool folder may write a probe file.
  const shardHost = {
    get slotsDir() {
      return slotPoolDir();
    },
    temporaryFolder: Deno.env.get('TMPDIR') || '/tmp',
    signal: ending,
    notice,
  };

  const ran = await attempt(trace, () =>
    Run.execute({
      compose,
      inspection,
      cleanupDocker,
      cleanupTimeoutMs,
      teardownCompose,
      teardownInspection,
      shardHost,
      builds: {
        docker: createDocker({ runner, signal: ending }),
        slotsDir: () => slotPoolDir(),
        notice,
        signal: ending,
      },
      cancel: () => cancellation.abort(),
      runs: newRunCounters(),
      context,
      task,
      forwarded: input.forwarded,
      json: input.json,
      shards: input.shards,
      wait: !input['no-wait'] && !noWaitFromEnvironment(),
    }),
  );

  if (!ran.success) {
    return ran;
  }

  // The run's notes go to the report; what is left is the command's result.
  const { notes, ...data } = ran.data;

  addNotes(trace.report, notes);

  return succeed(data);
}

export async function runExec(
  command: TaskCommand,
  terminal: { inputIsTerminal: () => boolean },
): Promise<OperationResult<unknown>> {
  const { input, context, trace, runner, signal } = command;
  const { inputIsTerminal } = terminal;
  const [, service] = input.command;
  const compose = createCompose({ runner, signal });
  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });

  const result = await attempt(trace, () =>
    Exec.execute({
      compose,
      inspection,
      context,
      service,
      argv: input.forwarded,
      environment: {},
      timeoutMs: execTimeoutMs,
      stdin: inputIsTerminal() ? 'closed' : 'inherit',
    }),
  );

  return result.success ? succeed({ service }) : result;
}
