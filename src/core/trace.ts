// What one invocation of Ace carries through every operation it runs: its identifiers and where
// the log lines go.
export type Trace = {
  invocationId: string;
  projectId: string | null;
  workspaceId: string | null;
  report: Record<string, unknown>;
  emit: (entry: Record<string, unknown>) => void;
};

// The one place a log line of an operation is built.
export function logOperation(
  trace: Trace,
  operation: string,
  event: 'started' | 'completed' | 'rejected' | 'failed',
  context: Record<string, unknown> = {},
): void {
  const levels = { started: 'info', completed: 'info', rejected: 'warn', failed: 'error' };

  trace.emit({
    timestamp: new Date().toISOString(),
    level: levels[event],
    event,
    invocationId: trace.invocationId,
    correlationId: trace.invocationId,
    transactionId: null,
    operation,
    projectId: trace.projectId,
    workspaceId: trace.workspaceId,
    context,
  });
}
