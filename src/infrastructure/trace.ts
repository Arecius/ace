import type { Operation, OperationResult } from '@/core/operation.ts';

export type Trace = {
  invocationId: string;
  projectId: string | null;
  workspaceId: string | null;
  report: Record<string, unknown>;
  emit: (entry: Record<string, unknown>) => void;
  output?: (text: string) => void;
};

export function operation<I, O>(
  name: string,
  trace: Trace,
  execute: (input: I) => Promise<OperationResult<O>>,
): Operation<I, O> {
  return {
    async execute(input) {
      const log = (event: string, level: string, context: Record<string, unknown> = {}): void => {
        trace.emit({
          timestamp: new Date().toISOString(),
          level,
          event,
          invocationId: trace.invocationId,
          correlationId: trace.invocationId,
          transactionId: null,
          operation: name,
          projectId: trace.projectId,
          workspaceId: trace.workspaceId,
          context,
        });
      };

      log('started', 'info');

      try {
        const result = await execute(input);
        log(
          result.success ? 'completed' : 'rejected',
          result.success ? 'info' : 'warn',
          result.success ? {} : { errors: result.errors },
        );

        return result;
      } catch (error) {
        log('failed', 'error', { errors: ['internal_error'] });
        throw error;
      }
    },
  };
}
