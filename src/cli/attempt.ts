import { type Failure, type OperationResult, Rejection, succeed } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';

// The result of a rejection, as the command line reports it.
export function failureOf({ errors, details }: Rejection): Failure {
  return {
    success: false,
    errors,
    ...(details ? { details } : {}),
  };
}

// The command line's bridge: the outcome of an operation as the result it reports. The
// rejection's fields land in the trace's report, where the report is read from; a caller with no
// trace to hold them passes null. The trace given is the one every operation inside `run` logs to,
// which is how the copies the command line makes with the project's id reach the log lines.
export async function attempt<T>(
  trace: Trace | null,
  run: () => Promise<T>,
): Promise<OperationResult<T>> {
  try {
    return succeed(await (trace ? runWithTrace(trace, run) : run()));
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    if (trace) {
      Object.assign(trace.report, error.fields);
    }

    return failureOf(error);
  }
}
