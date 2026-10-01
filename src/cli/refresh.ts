import { fail, type OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createHostInspector } from '@/infrastructure/workspace-host.ts';
import type { Project } from '@/projects/schemas.ts';
import { probePort } from '@/workspaces/identity.ts';
import { createRefresh } from '@/workspaces/operations/refresh.ts';
import type { Workspace } from '@/workspaces/schemas.ts';
import type { Arguments } from './arguments.ts';

type RefreshCommand = {
  input: Arguments;
  project: Project;
  workspace: Workspace | null;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  available?: (port: number, protocol: 'tcp' | 'udp') => Promise<boolean>;
};

// `ace workspace refresh <name> [--reallocate-ports] [--yes]`: without --yes it only shows
// the impact. The workspace is named explicitly, never inferred from the cwd.
export function runRefresh({
  input,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
  available = probePort,
}: RefreshCommand): Promise<OperationResult<unknown>> {
  const [, , name, ...extra] = input.command;

  if (!name || extra.length) {
    return Promise.resolve(fail('arguments_invalid'));
  }

  if (!workspace || workspace.name !== name) {
    return Promise.resolve(fail('workspace_not_found'));
  }

  // The router does not declare this flag yet; read the raw kebab-case key like allow-destructive.
  const flags = input as Arguments & { 'reallocate-ports'?: boolean };
  const docker = createDocker({ runner, signal });

  return createRefresh({
    state,
    compose: createCompose({ runner, signal, stateDirectory: state.directory, trace }),
    inspection: createDockerInspection({ docker, signal }),
    inspectHost: createHostInspector(docker),
    available,
    trace,
    signal,
  }).execute({
    project,
    workspace,
    reallocatePorts: flags['reallocate-ports'] === true,
    apply: input.yes === true,
  });
}
