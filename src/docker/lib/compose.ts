import { reject, rejectTool } from '@/core/operation.ts';
import { ComposeSchema, type ComposeModel } from '@/docker/lib/composeModel.ts';
import { currentTrace } from '@/core/trace.ts';
import {
  DockerReadCaptureBytes,
  runDocker,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';

export type ComposeInvocation = {
  prefix: string[];
  environment: Record<string, string>;
  directory: string;
  model: ComposeModel;
};

// Runs Compose for an invocation somebody else built: the command itself and the rendered model.
export function createComposeCommands(input: { runner: ProcessRunner; signal: AbortSignal }) {
  const { runner, signal } = input;

  const deps = { runner, signal };

  return {
    command: (...args: Tail<Parameters<typeof command>>) => command(deps, ...args),
    normalize: (...args: Tail<Parameters<typeof normalize>>) => normalize(deps, ...args),
  };
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
type ComposeDependencies = { runner: ProcessRunner; signal: AbortSignal };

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

async function command(
  deps: ComposeDependencies,
  input: {
    invocation: Omit<ComposeInvocation, 'model'>;
    argv: string[];
    stream?: boolean;
    // `inherit` hands the terminal to the child, which interactive commands need.
    output?: 'capture' | 'stream' | 'inherit';
    stdin?: 'closed' | 'inherit';
    timeoutMs?: number | null;
    linePrefix?: string;
    // Ends this command early, as a cancel does: a sharded run's task deadline.
    until?: AbortSignal;
    beforeInterrupt?: (exited: Promise<unknown>) => Promise<void>;
    onInterrupt?: () => void;
    // Raised for output Ace parses; see DockerReadCaptureBytes.
    captureBytes?: number;
    // Compose's lines on standard error (`Container … Started`) go out as `compose_step` events
    // while it runs, for a command whose output is otherwise only read at its end.
    steps?: boolean;
  },
): Promise<ProcessOutcome> {
  const {
    invocation,
    argv,
    stream = false,
    output = stream ? 'stream' : 'capture',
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
    argv: [...invocation.prefix, ...argv],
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

async function normalize(
  deps: ComposeDependencies,
  invocation: Omit<ComposeInvocation, 'model'>,
): Promise<ComposeModel> {
  const outcome = await command(deps, {
    invocation,
    argv: ['config', '--format', 'json'],
    captureBytes: DockerReadCaptureBytes,
  });

  if (outcome.truncated) {
    reject('compose_output_invalid');
  }

  if (!processSucceeded(outcome)) {
    rejectTool('docker compose', 'compose_failed', outcome, {
      childExitCode: outcome.exitCode,
    });
  }

  let parsed;

  try {
    parsed = ComposeSchema.safeParse(JSON.parse(outcome.stdout));
  } catch {
    reject('compose_output_invalid');
  }

  return parsed.success ? parsed.data : reject('compose_output_invalid');
}
