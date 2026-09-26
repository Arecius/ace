import { fail, type OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { createDown } from '@/stacks/operations/down.ts';
import { createLogs } from '@/stacks/operations/logs.ts';
import { createOpen } from '@/stacks/operations/open.ts';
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
    return createUp({ state, compose, docker, inspection, trace, signal }).execute({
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

export function runOpen({
  input,
  project,
  workspace,
  state,
  trace,
}: Omit<StackCommand, 'runner' | 'signal'>): Promise<OperationResult<unknown>> {
  const [, endpoint, ...extra] = input.command;

  if (extra.length) {
    return Promise.resolve(fail('arguments_invalid'));
  }

  // Only --print is implemented; launching a browser is an optional later module.
  if (!input.print) {
    return Promise.resolve(fail('command_unavailable'));
  }

  return createOpen({ state, trace }).execute({ project, workspace, endpoint: endpoint ?? null });
}
