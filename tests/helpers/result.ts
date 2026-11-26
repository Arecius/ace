import { type OperationResult, Rejection, succeed } from '@/core/operation.ts';
import { failureOf } from '@/cli/attempt.ts';

// What a call gave, as a value a test can compare whole: its data, or the identifiers (and the
// tool's words) of its rejection. A defect is thrown as it was.
export async function resultOf<T>(run: () => T | Promise<T>): Promise<OperationResult<T>> {
  try {
    return succeed(await run());
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return failureOf(error);
  }
}
