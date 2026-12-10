import { operation } from '@/core/operation.ts';
import { generateOperationLabels } from '@/runs/lib/labels.ts';

type RetrieveContainerLabelsInput = {
  // The run's operation id, its owner's socket and its task.
  operationId: string;
  owner: string;
  task: string;
};

/**
 * Runs.RetrieveContainerLabels: the labels a container a run makes carries, so an interrupted run
 * removes exactly its own containers and a teardown finds the runs that still have one.
 *
 * @returns The labels, by name.
 */
export const RetrieveContainerLabels = operation({
  name: 'Runs.RetrieveContainerLabels',
  context: ({ operationId }: RetrieveContainerLabelsInput) => ({ operationId }),
  process,
});

function process({
  operationId,
  owner,
  task,
}: RetrieveContainerLabelsInput): Record<string, string> {
  return {
    ...generateOperationLabels(operationId),
    'dev.ace.owner': owner,
    'dev.ace.task': task,
  };
}
