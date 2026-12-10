import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import { type Changes, recordChange, updateChange } from '@/core/changes.ts';
import type { Docker } from '@/docker/docker.ts';
import { StartContainers } from '@/docker/operations/startContainers.ts';
import { StopContainers } from '@/docker/operations/stopContainers.ts';
import { RunHelper } from '@/volumes/operations/runHelper.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { sizeScript } from '@/volumes/lib/scripts.ts';

type CopyPausedInput = {
  docker: Docker;
  restartDocker: Docker;
  running: string[];
  confirmCopy: boolean;
  copy: () => Promise<unknown>;
  source: string;
  image: string;
  full?: boolean;
  // Whose volume this is and which services hold it, for what is said about stopping them.
  notice?: NoticeSink;
  workspace?: string;
  volume?: string;
  services?: string[];
};

/** Stops the source around a copy and restarts it.
 * @returns The stopped containers.
 * @error `volume_seed_confirmation_required`: a running full copy was not confirmed.
 * @error `disk_space_insufficient`: the copy will not fit.
 * @error `volume_copy_failed`: the size cannot be read.
 * @error `volume_copy_tool_missing`: the size helper lacks a tool.
 * @error `volume_seed_source_stop_failed`: the source did not stop.
 * @error `volume_seed_source_restart_failed`: the source did not restart.
 */
export const CopyPaused = operation({ name: 'Volumes.CopyPaused', validate, process });

async function validate(input: CopyPausedInput) {
  const { docker, running, confirmCopy, source, image, full = true } = input;

  if (full) {
    if (running.length && !confirmCopy) {
      reject('volume_seed_confirmation_required');
    }

    await roomForCopy({ docker }, source, image);
  }
}

// Copies with the source's running service stopped, and starts it again whatever happens. A
// full copy of a running source takes minutes, so it needs the user's yes first. Returns the
// containers it stopped and started.
async function process(input: CopyPausedInput): Promise<string[]> {
  const { docker, restartDocker, running, copy } = input;
  const stop = running.length ? announceStop(input) : null;

  let resumed = false;

  try {
    await pause({ docker }, running);
    await copy();
  } finally {
    resumed = await resume({ restartDocker }, running);

    if (stop && resumed) {
      announceStarted(input, stop);
    }
  }

  return resumed ? running : reject('volume_seed_source_restart_failed');
}

// The source is another workspace than the one being acted on, so stopping it is said before it
// happens, and noted in the report, which a `--json` caller reads.
function announceStop(input: CopyPausedInput): Changes['sourceStops'] {
  const { notice = () => {}, workspace = '', volume = '', services = [] } = input;
  notice({ id: 'volume_source_stopping', key: volume, from: workspace, services });

  return recordChange('sourceStops', { workspace, volume, services, startedAgain: false });
}

function announceStarted(
  { notice = () => {} }: CopyPausedInput,
  stop: Changes['sourceStops'],
): void {
  const { workspace: from, volume: key, services } = stop;

  updateChange('sourceStops', stop, { startedAgain: true });
  notice({ id: 'volume_source_started', key, from, services });
}

// A full copy needs the source's size, with a tenth spare, free on Docker's disk.
async function roomForCopy(
  { docker }: { docker: Docker },
  source: string,
  image: string,
): Promise<void> {
  const sizes = await RunHelper.execute({
    docker,
    image,
    mounts: [{ volume: source, destination: '/v', readOnly: true }],
    script: sizeScript,
  });

  const [usedKb, freeKb] = sizes.trim().split('\n').map(Number);

  if (!Number.isFinite(usedKb) || !Number.isFinite(freeKb)) {
    reject('volume_copy_failed');
  }

  if (usedKb * 1.1 > freeKb) {
    reject('disk_space_insufficient');
  }
}

async function pause({ docker }: { docker: Docker }, ids: string[]): Promise<void> {
  if (!ids.length) {
    return;
  }

  const stopped = await StopContainers.execute({ docker, ids });

  if (!processSucceeded(stopped)) {
    rejectTool('docker', 'volume_seed_source_stop_failed', stopped);
  }
}

async function resume(
  { restartDocker }: { restartDocker: Docker },
  ids: string[],
): Promise<boolean> {
  if (!ids.length) {
    return true;
  }

  return StartContainers.execute({ docker: restartDocker, ids });
}
