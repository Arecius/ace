import type { Operation, OperationResult } from '@/core/operation.ts';
import { logOperation, type Trace } from '@/core/trace.ts';

// Until the last operation is on the base of `core/operation.ts`, its callers find the type here.
export type { Trace };

// The base of an operation that returns a result. New operations use `operation` of
// `core/operation.ts`; this one goes with the last operation that returns results.
export function operation<I, O>(
  name: string,
  trace: Trace,
  execute: (input: I) => Promise<OperationResult<O>>,
): Operation<I, O> {
  return {
    async execute(input) {
      logOperation(trace, name, 'started');

      try {
        const result = await execute(input);

        if (result.success) {
          logOperation(trace, name, 'completed');
        } else {
          logOperation(trace, name, 'rejected', { errors: result.errors });
        }

        return result;
      } catch (error) {
        logOperation(trace, name, 'failed', { errors: [{ id: 'internal_error' }] });
        throw error;
      }
    },
  };
}
