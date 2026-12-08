import { fail, failWithDetails, type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { NoticeSink } from '@/core/notice.ts';
import type { Trace } from '@/core/trace.ts';
import { Down } from '@/stacks/operations/down.ts';
import { Select } from '@/projects/operations/select.ts';
import { RestoreCopies } from '@/workspaces/operations/restoreCopies.ts';
import { Logs } from '@/stacks/operations/logs.ts';
import { Open, resolveOpener } from '@/stacks/operations/open.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { Restart } from '@/stacks/operations/restart.ts';
import { Start as StackStart } from '@/stacks/operations/start.ts';
import { Status } from '@/stacks/operations/status.ts';
import { Stop } from '@/stacks/operations/stop.ts';
import type { StackVariant } from '@/stacks/variants.ts';
import { Derive, type DerivedContext } from '@/stacks/operations/derive.ts';
import { refuseArguments } from './refusal.ts';
import type { Arguments } from './arguments.ts';

type StackCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

type DeriveCommand = {
  input: Arguments;
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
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

// The context a command works on. Only `ace up` may change the variant of a running stack; it
// derives in `Workspaces.Up`.
export function deriveContext(options: DeriveCommand): Promise<OperationResult<DerivedContext>> {
  const { input, cwd, trace, runner, signal, probe } = options;

  const inspection = createDockerInspection({
    docker: createDocker({ runner, signal }),
    signal,
  });

  return attempt(trace, () =>
    Derive.execute({
      inspection,
      probe,
      directory: cwd,
      workspace: input.workspace,
      variant: requestedVariant(input),
    }),
  );
}

// Before `ace down` derives its context: a named workspace gets the files it lacks, which Compose
// reads to take a stack down too.
export function restoreCopies(
  options: DeriveCommand & { notice: NoticeSink },
): Promise<OperationResult<unknown>> {
  const { input, cwd, trace, runner, signal, notice } = options;

  return attempt(trace, async () => {
    const context = await Select.execute({ directory: cwd, workspace: input.workspace });
    const git = createGit({ runner, signal });

    return RestoreCopies.execute({ git, context, notice });
  });
}

// Whether the operands fit the stack action; checked before anything is derived or run.
export function stackArgumentsValid(action: string, operands: string[]): boolean {
  if (action === 'down' || action === 'status') {
    return operands.length === 0;
  }

  return action !== 'logs' || operands.length <= 1;
}

export async function runStack(command: StackCommand): Promise<OperationResult<unknown>> {
  const { input, context, trace, runner, signal } = command;
  const [action, ...operands] = input.command;
  const compose = createCompose({ runner, signal });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  if (action === 'stop') {
    return attempt(trace, () =>
      Stop.execute({ compose, docker, inspection, context, services: operands }),
    );
  }

  if (action === 'down') {
    const removed = await attempt(trace, () =>
      Down.execute({
        compose,
        docker,
        inspection,
        context,
        force: input.force,
        volumes: input.volumes,
        rmi: input.rmi,
      }),
    );

    // A missing persistent volume is a diagnostic of the report, beside the result that lists it.
    if (removed.success && removed.data.missingVolumes.length) {
      const { report } = trace;

      report.diagnostics = removed.data.missingVolumes.map((volume) => ({
        id: 'volume_missing',
        volume,
      }));
    }

    return removed;
  }

  if (action === 'status') {
    return attempt(trace, () => Status.execute({ inspection, context, docker }));
  }

  if (action === 'logs') {
    return attempt(trace, () =>
      Logs.execute({
        compose,
        context,
        service: operands[0] ?? null,
        follow: input.follow,
        tail: input.tail ?? defaultLogTail,
      }),
    );
  }

  return refuseArguments(trace, `Unknown command ${action}.`);
}

export async function runOpen(command: StackCommand): Promise<OperationResult<unknown>> {
  const { input, context, trace, runner, signal } = command;
  const [, endpoint] = input.command;

  const resolved = await attempt(trace, () =>
    Open.execute({ context, endpoint: endpoint ?? null }),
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
  const opened = await attempt(null, () =>
    runner.run({
      executable: opener.executable,
      argv: [resolved.data.url],
      cwd: context.projectRoot,
      env: opener.env,
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 10000,
      signal,
    }),
  );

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

export function runRestart(command: StackCommand): Promise<OperationResult<unknown>> {
  const { input, context, trace, runner, signal } = command;
  const compose = createCompose({ runner, signal });

  return attempt(trace, () =>
    Restart.execute({
      compose,
      context,
      services: [...input.command.slice(1), ...input.services],
    }),
  );
}

export function runStart(command: StackCommand): Promise<OperationResult<unknown>> {
  const { input, context, trace, runner, signal } = command;
  const compose = createCompose({ runner, signal });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  return attempt(trace, () =>
    StackStart.execute({
      compose,
      docker,
      inspection,
      context,
      services: [...input.command.slice(1), ...input.services],
    }),
  );
}
