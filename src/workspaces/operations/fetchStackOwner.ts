import { operation } from '@/core/operation.ts';
import { stackOwner, type StackOwnerInput } from '@/workspaces/lib/stackOwner.ts';

/**
 * Workspaces.FetchStackOwner: classifies a stack by where it ran and which checkout uses its folder.
 *
 * @returns Whether the stack is a leftover of this checkout, foreign, or of unknown ownership.
 */
export const FetchStackOwner = operation({
  name: 'Workspaces.FetchStackOwner',
  context: ({ project, stack }: StackOwnerInput) => ({ project, stack }),
  process: stackOwner,
});
