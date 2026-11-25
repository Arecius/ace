import { attempt, fail, failWithDetails, type OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createDown } from '@/stacks/operations/down.ts';
import { createLogs } from '@/stacks/operations/logs.ts';
import { createOpen, resolveOpener } from '@/stacks/operations/open.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import { createRestart } from '@/stacks/operations/restart.ts';
import { createStart as createStackStart } from '@/stacks/operations/start.ts';
import { createStatus } from '@/stacks/operations/status.ts';
import { createStop } from '@/stacks/operations/stop.ts';
import { describeVariant, sameVariant, type StackVariant } from '@/stacks/variants.ts';
import { createDerive, type DerivedContext } from '@/stacks/operations/derive.ts';
import { refuseArguments } from './refusal.ts';
import type { Arguments } from './arguments.ts';

type StackCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

export const stackOperations: Record<string, string> = {
  stop: 'Stacks.Stop',
  down: 'Stacks.Down',
  status: 'Stacks.Status',
  logs: 'Stacks.Logs',
};

const defaultLogTail = 200;

// The context of the current directory, or of the named workspace of the same project, derived
// from ace.yaml, the filesystem, Git and Docker.
// The variant named on the command line, or undefined when neither --variant nor --set was given.
export function requestedVariant(input: Arguments): StackVariant | undefined {
  if (input.variant === undefined && !Object.keys(input.sets).length) {
    return undefined;
  }

  return { name: input.variant ?? null, set: input.sets };
}

// A variant asked for that differs from the one the stack's containers carry. Only `ace up` may
// change it (`changeVariant`); other commands would render the stack differently from what runs.
export async function deriveContext({
  input,
  cwd,
  trace,
  runner,
  signal,
  probe,
  changeVariant = false,
}: {
  input: Arguments;
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  changeVariant?: boolean;
}): Promise<OperationResult<DerivedContext>> {
  const inspection = createDockerInspection({
    docker: createDocker({ runner, signal }),
    signal,
  });

  const derived = await attempt(trace, () =>
    createDerive({ inspection, probe, trace }).execute({
      directory: cwd,
      workspace: input.workspace,
      variant: requestedVariant(input),
    }),
  );

  if (!derived.success || changeVariant) {
    return derived;
  }

  const { variant, runningVariant } = derived.data;

  if (runningVariant && !sameVariant(variant, runningVariant)) {
    return fail(
      `variant_mismatch:${describeVariant(runningVariant, { values: false })}:${describeVariant(variant, { values: false })}`,
    );
  }

  return derived;
}

// Whether the operands fit the stack action; checked before anything is derived or run.
export function stackArgumentsValid(action: string, operands: string[]): boolean {
  if (action === 'down' || action === 'status') {
    return operands.length === 0;
  }

  return action !== 'logs' || operands.length <= 1;
}

export function runStack({
  input,
  context,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const [action, ...operands] = input.command;
  const compose = createCompose({ runner, signal, trace });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  if (action === 'stop') {
    return attempt(trace, () =>
      createStop({ compose, trace }).execute({ context, services: operands }),
    );
  }

  if (action === 'down') {
    return attempt(trace, () =>
      createDown({ compose, docker, trace }).execute({
        context,
        force: input.force,
        volumes: input.volumes,
        rmi: input.rmi,
      }),
    );
  }

  if (action === 'status') {
    return attempt(trace, () => createStatus({ inspection, trace }).execute({ context }));
  }

  if (action === 'logs') {
    return attempt(trace, () =>
      createLogs({ compose, trace }).execute({
        context,
        service: operands[0] ?? null,
        follow: input.follow,
        tail: input.tail ?? defaultLogTail,
      }),
    );
  }

  return Promise.resolve(refuseArguments(trace, `Unknown command ${action}.`));
}

export async function runOpen({
  input,
  context,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const [, endpoint] = input.command;

  const resolved = await attempt(trace, () =>
    createOpen({ trace }).execute({ context, endpoint: endpoint ?? null }),
  );

  // --print only reports the URL; it never launches a browser.
  if (!resolved.success || input.print) {
    return resolved;
  }

  const opener = resolveOpener();

  if (!opener) {
    return fail('unsupported_platform');
  }

  // The URL is the opener's only argument; no shell is involved.
  const opened = await runner.run({
    executable: opener.executable,
    argv: [resolved.data.url],
    cwd: context.projectRoot,
    env: opener.env,
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 10000,
    signal,
  });

  // A spawn failure keeps the runner's own error (process_unavailable, permission_required).
  if (!opened.success) {
    return opened;
  }

  const { cancelled, timedOut, stderr, exitCode } = opened.data;

  if (cancelled) {
    return fail('operation_cancelled');
  }

  if (timedOut) {
    return fail('operation_timeout');
  }

  if (!processSucceeded(opened.data)) {
    return failWithDetails('opener_failed', { stderr, exitCode }, 'browser opener');
  }

  return resolved;
}

export function runRestart({
  input,
  context,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const compose = createCompose({ runner, signal, trace });

  return attempt(trace, () =>
    createRestart({ compose, trace }).execute({
      context,
      services: [...input.command.slice(1), ...input.services],
    }),
  );
}

export function runStart({
  input,
  context,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const compose = createCompose({ runner, signal, trace });

  return attempt(trace, () =>
    createStackStart({ compose, trace }).execute({
      context,
      services: [...input.command.slice(1), ...input.services],
    }),
  );
}
