import { operation } from '@/core/operation.ts';
import { type ProxySyncInput, trySyncProxy } from '@/stacks/operations/proxy/sync.ts';

/**
 * Stacks.SyncProxyAfterTeardown: updates the shared proxy after a stack is removed.
 *
 * @returns Nothing. A proxy refusal is announced and recorded in the report.
 */
export const SyncProxyAfterTeardown = operation({
  name: 'Stacks.SyncProxyAfterTeardown',
  context: ({ workspace }: ProxySyncInput) => ({ workspace }),
  process: trySyncProxy,
});
