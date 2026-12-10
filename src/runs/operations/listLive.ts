import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { type LiveRun, liveRuns } from '@/runs/queries/liveRuns.ts';
import { FetchFolder } from '@/slots/operations/fetchFolder.ts';

type ListLiveInput = { docker: Docker; project: string };

/**
 * Runs.ListLive: the runs of the project whose owner still lives, found by their records in the
 * slot folder and by the labels of their containers. Only a refused owner socket is taken for dead.
 *
 * @returns Each live run: its owner's socket and its task.
 * @error `run_owner_invalid`: a record of a run cannot be trusted.
 * @error `docker_inspect_failed`: Docker could not list the run containers.
 */
export const ListLive = operation({
  name: 'Runs.ListLive',
  context: ({ project }: ListLiveInput) => ({ project }),
  validate,
  process,
});

async function validate({ docker, project }: ListLiveInput): Promise<LiveRun[]> {
  return liveRuns(docker, project, await FetchFolder.execute({}));
}

function process(_input: ListLiveInput, live: LiveRun[]): LiveRun[] {
  return live;
}
