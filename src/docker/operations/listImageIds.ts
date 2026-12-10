import { operation } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type ImageSelection = { all: true } | { repository: string } | { reference: string };

type ListImageIdsInput = {
  docker: Pick<Docker, 'command'>;
  selection: ImageSelection;
  bestEffort?: boolean;
  deadline?: number;
};

type Listing = { outcome: ProcessOutcome; ids: string[] };

type ListImageIdsOperation = {
  execute(input: ListImageIdsInput & { bestEffort?: false }): Promise<Listing>;
  execute(input: ListImageIdsInput): Promise<Listing | null>;
};

/** Lists image IDs from the whole store, a repository, or one reference.
 * @returns Docker's outcome and the listed IDs, or null when a best-effort command could not run.
 */
export const ListImageIds = operation({
  name: 'Docker.ListImageIds',
  context: ({ selection }: ListImageIdsInput) => selection,
  validate,

  process(_input, listed) {
    return listed;
  },
}) as ListImageIdsOperation;

async function validate({ docker, selection, bestEffort, deadline }: ListImageIdsInput) {
  const argv = ['image', 'ls', ...listArgs(selection)];

  const outcome = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  if (!outcome) {
    return null;
  }

  const ids = processSucceeded(outcome) ? outputLines(outcome.stdout) : [];

  return {
    outcome,
    ids: 'repository' in selection ? ids.map((line) => line.split('\t')[0]) : ids,
  };
}

function listArgs(selection: ImageSelection): string[] {
  if ('all' in selection) {
    return ['--all', '--no-trunc', '--format', '{{.ID}}'];
  }

  if ('repository' in selection) {
    return ['--no-trunc', '--format', '{{.ID}}\t{{.Tag}}', selection.repository];
  }

  return ['--quiet', selection.reference];
}
