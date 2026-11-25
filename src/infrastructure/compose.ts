import { reject, rejectTool, unwrap } from '@/core/operation.ts';
import { ComposeSchema, type ComposeModel } from '@/infrastructure/compose-model.ts';
import type { Trace } from './trace.ts';
import {
  DockerReadCaptureBytes,
  runDocker,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from './process.ts';

export type ComposeInvocation = {
  prefix: string[];
  environment: Record<string, string>;
  directory: string;
  model: ComposeModel;
};

// Runs Compose for an invocation somebody else built: the command itself and the rendered model.
export function createComposeCommands({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const { report } = trace;

  function stepEvents(): (bytes: Uint8Array, source: 'stdout' | 'stderr') => void {
    const decoder = new TextDecoder();
    let pending = '';

    return (bytes, source) => {
      if (source !== 'stderr') {
        return;
      }

      const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');

      pending = lines.pop()!;

      for (const line of lines.filter((text) => text.trim())) {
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
    };
  }

  async function command({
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
  }: {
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
  }): Promise<ProcessOutcome> {
    const outcome = unwrap(
      await runDocker(runner, {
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
      }),
    );

    if (outcome.cancelled) {
      reject('operation_cancelled');
    }

    if (outcome.timedOut) {
      reject('operation_timeout');
    }

    return outcome;
  }

  async function normalize(invocation: Omit<ComposeInvocation, 'model'>): Promise<ComposeModel> {
    const outcome = await command({
      invocation,
      argv: ['config', '--format', 'json'],
      captureBytes: DockerReadCaptureBytes,
    });

    if (outcome.truncated) {
      reject('compose_output_invalid');
    }

    if (!processSucceeded(outcome)) {
      // Written here, not as a field of the rejection: callers that carry on after this refusal
      // (the doctor, a plan) never hand it to the command line, which still reads the key.
      report.childExitCode = outcome.exitCode;

      rejectTool('docker compose', 'compose_failed', outcome);
    }

    let parsed;

    try {
      parsed = ComposeSchema.safeParse(JSON.parse(outcome.stdout));
    } catch {
      reject('compose_output_invalid');
    }

    return parsed.success ? parsed.data : reject('compose_output_invalid');
  }

  return { command, normalize };
}
