import { fail, failWithDetails, type OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { createDown } from '@/stacks/operations/down.ts';
import { createLogs } from '@/stacks/operations/logs.ts';
import { createOpen, resolveOpener } from '@/stacks/operations/open.ts';
import { createRestart } from '@/stacks/operations/restart.ts';
import { createStart as createStackStart } from '@/stacks/operations/start.ts';
import { createStatus } from '@/stacks/operations/status.ts';
import { createStop } from '@/stacks/operations/stop.ts';
import { createUp } from '@/stacks/operations/up.ts';
import type { Workspace } from '@/workspaces/schemas.ts';
import type { Arguments } from './arguments.ts';

type StackCommand = {
  input: Arguments;
  project: Project;
  workspace: Workspace | null;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

export const stackOperations: Record<string, string> = {
  up: 'Stacks.Up',
  stop: 'Stacks.Stop',
  down: 'Stacks.Down',
  status: 'Stacks.Status',
  logs: 'Stacks.Logs',
};

const defaultLogTail = 200;

export function runStack({
  input,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const [, action, ...operands] = input.command;
  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  if (action === 'up') {
    // Startup task cleanup must still run after the caller's signal aborts the task.
    const cleanupDocker = createDocker({ runner, signal: new AbortController().signal });

    return createUp({ state, compose, docker, inspection, cleanupDocker, trace, signal }).execute({
      project,
      workspace,
      services: operands,
    });
  }

  if (action === 'stop') {
    return createStop({ state, compose, inspection, trace, signal }).execute({
      project,
      workspace,
      services: operands,
    });
  }

  if (action === 'down' && operands.length === 0) {
    return createDown({ state, compose, docker, inspection, trace, signal }).execute({
      project,
      workspace,
    });
  }

  if (action === 'status' && operands.length === 0) {
    return createStatus({ inspection, trace }).execute({ project, workspace });
  }

  if (action === 'logs' && operands.length <= 1) {
    return createLogs({ state, compose, trace }).execute({
      project,
      workspace,
      service: operands[0] ?? null,
      follow: input.follow,
      tail: input.tail ?? defaultLogTail,
    });
  }

  return Promise.resolve(fail('arguments_invalid'));
}

export async function runOpen({
  input,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const [, endpoint, ...extra] = input.command;

  if (extra.length) {
    return fail('arguments_invalid');
  }

  const resolved = await createOpen({ state, trace }).execute({
    project,
    workspace,
    endpoint: endpoint ?? null,
  });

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
    cwd: project.root,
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
    return failWithDetails('opener_failed', { stderr, exitCode });
  }

  return resolved;
}

export function runRestart({
  input,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });

  return createRestart({ state, compose, trace, signal }).execute({
    project,
    workspace,
    services: [...input.command.slice(1), ...input.services],
  });
}

export function runStart({
  input,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
}: StackCommand): Promise<OperationResult<unknown>> {
  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });

  return createStackStart({ state, compose, trace, signal }).execute({
    project,
    workspace,
    services: [...input.command.slice(1), ...input.services],
  });
}
