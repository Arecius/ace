import { operation } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type ListContainerIdsInput = {
  docker: Pick<Docker, 'command'>;
  all?: boolean;
  noTrunc?: boolean;
  bestEffort?: boolean;
  deadline?: number;
};

type Listing = { outcome: ProcessOutcome; ids: string[] };

type ListContainerIdsOperation = {
  execute(input: ListContainerIdsInput & { bestEffort?: false }): Promise<Listing>;
  execute(input: ListContainerIdsInput): Promise<Listing | null>;
};

/** Lists container IDs, optionally including stopped containers.
 * @returns Docker's outcome and the IDs it listed, or null when a best-effort command could not run.
 */
export const ListContainerIds = operation({
  name: 'Docker.ListContainerIds',
  context: ({ all }: ListContainerIdsInput) => ({ all }),
  validate,

  process(_input, listed) {
    return listed;
  },
}) as ListContainerIdsOperation;

async function validate({ docker, all, noTrunc, bestEffort, deadline }: ListContainerIdsInput) {
  const argv = ['ps', ...(all ? ['--all'] : []), '--quiet', ...(noTrunc ? ['--no-trunc'] : [])];

  const outcome = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  if (!outcome) {
    return null;
  }

  const ids = all
    ? outputLines(outcome.stdout)
    : outcome.stdout.trim().split(/\s+/).filter(Boolean);

  return { outcome, ids: processSucceeded(outcome) ? ids : [] };
}
