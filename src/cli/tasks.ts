import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createExec } from '@/tasks/operations/exec.ts';
import { createRun } from '@/tasks/operations/run.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';
import type { Arguments } from './arguments.ts';

type TaskCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

// An ad-hoc exec is user-driven, so it gets the longest timeout a declared task may have.
const execTimeoutMs = 86400 * 1000;

export function runTask({
  input,
  task,
  context,
  trace,
  runner,
  signal,
}: TaskCommand & { task: string }): Promise<OperationResult<unknown>> {
  const compose = createCompose({ runner, signal, trace });
  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });
  // Cleanup must still run after the caller's signal aborts the task.
  const cleanupDocker = createDocker({ runner, signal: new AbortController().signal });

  return createRun({ compose, inspection, cleanupDocker, trace }).execute({
    context,
    task,
    forwarded: input.forwarded,
    json: input.json,
  });
}

export async function runExec({
  input,
  context,
  trace,
  runner,
  signal,
}: TaskCommand): Promise<OperationResult<unknown>> {
  const [, service] = input.command;
  const compose = createCompose({ runner, signal, trace });
  const prepared = await compose.prepare({ context });

  if (!prepared.success) {
    return prepared;
  }

  const { model, ...invocation } = prepared.data;

  if (!model.services[service]) {
    return fail('service_unknown');
  }

  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });

  const result = await createExec({ compose, inspection, trace }).execute({
    invocation,
    composeProject: context.composeProject,
    service,
    argv: input.forwarded,
    environment: {},
    timeoutMs: execTimeoutMs,
  });

  return result.success ? succeed({ service }) : result;
}
