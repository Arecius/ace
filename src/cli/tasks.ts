import { attempt, fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createGit } from '@/infrastructure/git.ts';
import { createSharedBuilds } from '@/stacks/shared-builds.ts';
import { createExec } from '@/tasks/operations/exec.ts';
import { createRun } from '@/tasks/operations/run.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Arguments } from './arguments.ts';

type TaskCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

// ACE_NO_WAIT=1 (or any value but empty, 0 or false) is --no-wait for every run of the shell.
function noWaitFromEnvironment(): boolean {
  const value = (Deno.env.get('ACE_NO_WAIT') ?? '').trim().toLowerCase();

  return value !== '' && value !== '0' && value !== 'false';
}

// An ad-hoc exec is user-driven, so it gets the longest timeout a declared task may have.
const execTimeoutMs = 86400 * 1000;

export function runTask({
  input,
  task,
  context,
  trace,
  runner,
  signal,
  abandon,
  notice,
  cleanupTimeoutMs,
}: TaskCommand & {
  task: string;
  cleanupTimeoutMs?: number;
  // Aborted by a second signal, which gives up the shard teardowns a cancel still runs.
  abandon: AbortSignal;
  notice: (line: string) => void;
}): Promise<OperationResult<unknown>> {
  const cancellation = new AbortController();
  const ending = AbortSignal.any([signal, cancellation.signal]);
  const compose = createCompose({ runner, signal: ending, trace });

  const inspection = createDockerInspection({
    docker: createDocker({ runner, signal: ending }),
    signal: ending,
  });

  // Cleanup must still run after the caller's signal aborts the task.
  const cleanupDocker = createDocker({ runner, signal: new AbortController().signal });
  const teardownCompose = createCompose({ runner, signal: abandon, trace });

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

  const Run = createRun({
    compose,
    inspection,
    cleanupDocker,
    cleanupTimeoutMs,
    teardownCompose,
    teardownInspection,
    shardHost,
    builds: createSharedBuilds({
      docker: createDocker({ runner, signal: ending }),
      git: createGit({ runner, signal: ending }),
      slotsDir: () => slotPoolDir(),
      notice,
      signal: ending,
    }),
    cancel: () => cancellation.abort(),
    trace,
  });

  return attempt(trace, () =>
    Run.execute({
      context,
      task,
      forwarded: input.forwarded,
      json: input.json,
      shards: input.shards,
      wait: !input['no-wait'] && !noWaitFromEnvironment(),
    }),
  );
}

export async function runExec(
  { input, context, trace, runner, signal }: TaskCommand,
  { inputIsTerminal }: { inputIsTerminal: () => boolean },
): Promise<OperationResult<unknown>> {
  const [, service] = input.command;
  const compose = createCompose({ runner, signal, trace });
  const prepared = await attempt(trace, () => compose.prepare({ context }));

  if (!prepared.success) {
    return prepared;
  }

  const { model, ...invocation } = prepared.data;

  if (!model.services[service]) {
    return fail('service_unknown');
  }

  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });

  const result = await attempt(trace, () =>
    createExec({ compose, inspection, trace }).execute({
      invocation,
      composeProject: context.composeProject,
      service,
      argv: input.forwarded,
      environment: {},
      timeoutMs: execTimeoutMs,
      stdin: inputIsTerminal() ? 'closed' : 'inherit',
    }),
  );

  return result.success ? succeed({ service }) : result;
}
