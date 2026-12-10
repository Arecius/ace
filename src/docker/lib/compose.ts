import { reject, Rejection } from '@/core/operation.ts';
import type { ComposeModel } from '@/docker/lib/composeModel.ts';
import { currentTrace } from '@/core/trace.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';
import { runDocker } from '@/infrastructure/process/supervisor.ts';

export type ComposeTarget = {
  directory: string;
  environment: Record<string, string>;
  files?: string[];
  environmentFiles?: string[];
  projectDirectory?: string;
  projectName?: string;
  profiles?: string[];
  // Per-command overrides go after all of the project's global options.
  trailingFiles?: string[];
};

export type ComposeInvocation = ComposeTarget & { model: ComposeModel };

type ComposeDependencies = { runner: ProcessRunner; signal: AbortSignal };

export type ComposeInput = { compose: Compose; invocation: ComposeTarget };

export type ComposeInterrupts = {
  beforeInterrupt?: (exited: Promise<unknown>) => Promise<void>;
  onInterrupt?: () => void;
};

type CommandInput = ComposeInterrupts & {
  invocation: ComposeTarget;
  argv: string[];
  output?: 'capture' | 'stream' | 'inherit';
  stdin?: 'closed' | 'inherit';
  timeoutMs?: number | null;
  linePrefix?: string;
  until?: AbortSignal;
  captureBytes?: number;
  // Emit Compose's stderr lines as step events while a captured command runs.
  steps?: boolean;
};

export function createCompose(dependencies: ComposeDependencies) {
  return { command: (input: CommandInput) => command(dependencies, input) };
}

export type Compose = ReturnType<typeof createCompose>;

export async function tryCompose(
  compose: Compose,
  request: CommandInput,
): Promise<ProcessOutcome | null> {
  try {
    return await compose.command(request);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

type StepEventState = { decoder: TextDecoder; pending: string };

function stepEvents(): (bytes: Uint8Array, source: 'stdout' | 'stderr') => void {
  return emitStepEvents.bind(null, { decoder: new TextDecoder(), pending: '' });
}

function emitStepEvents(
  state: StepEventState,
  bytes: Uint8Array,
  source: 'stdout' | 'stderr',
): void {
  const current = state;

  if (source !== 'stderr') {
    return;
  }

  const lines = (current.pending + current.decoder.decode(bytes, { stream: true })).split('\n');
  current.pending = lines.pop()!;

  for (const line of lines.filter((text) => text.trim())) {
    const trace = currentTrace();
    trace.emit({
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'compose_step',
      invocationId: trace.invocationId,
      correlationId: trace.invocationId,
      transactionId: null,
      operation: 'Compose',
      projectId: trace.projectId,
      workspaceId: trace.workspaceId,
      context: { line },
    });
  }
}

async function command(deps: ComposeDependencies, input: CommandInput): Promise<ProcessOutcome> {
  const {
    invocation,
    argv,
    output = 'capture',
    stdin = 'closed',
    timeoutMs = 120000,
    linePrefix,
    until,
    beforeInterrupt,
    onInterrupt,
    captureBytes,
    steps = false,
  } = input;

  const { runner, signal } = deps;

  const outcome = await runDocker(runner, {
    argv: [...prefixOf(invocation), ...argv],
    cwd: invocation.directory,
    env: invocation.environment,
    stdin,
    output,
    timeoutMs,
    signal: until ? AbortSignal.any([signal, until]) : signal,
    ...(linePrefix === undefined ? {} : { linePrefix }),
    ...(beforeInterrupt === undefined ? {} : { beforeInterrupt }),
    ...(onInterrupt === undefined ? {} : { onInterrupt }),
    ...(captureBytes === undefined ? {} : { captureBytes }),
    ...(steps ? { onOutput: stepEvents() } : {}),
  });

  if (outcome.cancelled) {
    reject('operation_cancelled');
  }

  if (outcome.timedOut) {
    reject('operation_timeout');
  }

  return outcome;
}

function prefixOf({
  files = [],
  environmentFiles = [],
  projectDirectory,
  projectName,
  profiles = [],
  trailingFiles = [],
}: ComposeTarget): string[] {
  return [
    'compose',
    ...files.flatMap((file) => ['-f', file]),
    ...environmentFiles.flatMap((file) => ['--env-file', file]),
    ...(projectDirectory === undefined ? [] : ['--project-directory', projectDirectory]),
    ...(projectName === undefined ? [] : ['--project-name', projectName]),
    ...profiles.flatMap((profile) => ['--profile', profile]),
    ...trailingFiles.flatMap((file) => ['-f', file]),
  ];
}

export function composeEnvironmentArgs(environment: Record<string, string>): string[] {
  return Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
}
