import { fail, succeed } from '@/core/operation.ts';
import { type DeployEntry, readEntries } from '@/deploys/record.ts';
import { stateDirectory } from '@/infrastructure/paths.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';

type ListInput = { projectId: string; environment?: string };

export function createList({ trace }: { trace: Trace }) {
  return operation<ListInput, DeployEntry[]>(
    'Deploys.List',
    trace,
    async ({ projectId, environment }) => {
      const directory = stateDirectory(projectId);

      if (!directory) {
        return fail('deploy_state_unavailable');
      }

      const entries = await readEntries(directory);

      return succeed(
        environment ? entries.filter((entry) => entry.environment === environment) : entries,
      );
    },
  );
}
