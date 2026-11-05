import { fail, type Failure } from '@/core/operation.ts';
import type { Trace } from '@/infrastructure/trace.ts';

// `arguments_invalid`, with a sentence saying what was wrong; the CLI adds the command's usage.
export function refuseArguments(trace: Trace, problem: string): Failure {
  const { report } = trace;

  report.arguments = { problem, usage: null };

  return fail('arguments_invalid');
}
