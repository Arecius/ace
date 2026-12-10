import { operation } from '@/core/operation.ts';
import type { HelpWarning } from '@/deploys/lib/opsChecks.ts';
import { helpWarnings } from '@/deploys/queries/helpWarnings.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type ListHelpWarningsInput = { context: ResolveOutput };

/**
 * Deploys.ListHelpWarnings: finds scripts with missing help and ops tasks with missing summaries.
 *
 * @returns The warnings in environment, script and task order.
 */
export const ListHelpWarnings = operation({
  name: 'Deploys.ListHelpWarnings',
  context: ({ context }: ListHelpWarningsInput) => ({ project: context.manifest.project.id }),
  process({ context }): Promise<HelpWarning[]> {
    return helpWarnings(context);
  },
});
