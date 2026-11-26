// What of Node's `AsyncLocalStorage` Ace uses. It is taken from the runtime's own built-in modules
// because importing `node:async_hooks` asks the type checker for `@types/node`, which this project
// does not install.
type Storage<T> = { run<R>(store: T, work: () => R): R; getStore(): T | undefined };

const { AsyncLocalStorage } = (
  globalThis as unknown as {
    process: {
      getBuiltinModule(id: 'node:async_hooks'): { AsyncLocalStorage: new <T>() => Storage<T> };
    };
  }
).process.getBuiltinModule('node:async_hooks');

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

const ambient = new AsyncLocalStorage<Trace>();

// A trace that writes nowhere: what an operation uses when nothing set one around its call.
export function silentTrace(): Trace {
  return {
    invocationId: 'silent',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };
}

// Runs `work` with `trace` as the one every operation inside it logs to, however deep and however
// many run at once.
export function runWithTrace<T>(trace: Trace, work: () => T): T {
  return ambient.run(trace, work);
}

// The trace of the command being run, or a silent one when there is none.
export function currentTrace(): Trace {
  return ambient.getStore() ?? silentTrace();
}
