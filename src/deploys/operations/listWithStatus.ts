import { operation } from '@/core/operation.ts';
import { type DeployHistory, List } from '@/deploys/operations/list.ts';
import { type DeployStatus, Status } from '@/deploys/operations/status.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type ListWithStatusInput = {
  git: Git;
  runner: ProcessRunner;
  signal: AbortSignal;
  context: ResolveOutput;
  environment?: string;
  // Called with the history when a status script is about to run, so the script's output follows
  // it and the history is never held up by the script.
  historyReady?: (history: DeployHistory) => void;
};

type ListWithStatusOutput = DeployHistory & { status: DeployStatus | null };

/**
 * Deploys.ListWithStatus: the history of `Deploys.List`, then, for one named environment that
 * declares a status script, that script as `Deploys.Status` runs it. The refusals of both pass
 * through.
 *
 * @returns The history, with what the status script gave as `status`; null when no environment
 *   was named or it declares no script.
 */
export const ListWithStatus = operation({
  name: 'Deploys.ListWithStatus',
  process,
});

async function process(input: ListWithStatusInput): Promise<ListWithStatusOutput> {
  const { git, runner, signal, context, environment, historyReady = () => {} } = input;
  const history = await List.execute({ git, context, environment });
  const status = environment ? context.manifest.deploy[environment].status : undefined;

  if (!environment || status === undefined) {
    return { ...history, status: null };
  }

  historyReady(history);

  const ran = await Status.execute({ runner, signal, context, environment, status });

  return { ...history, status: ran };
}
