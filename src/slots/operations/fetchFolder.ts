import { join } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { fitsSocketPath } from '@/infrastructure/localSockets.ts';
import { socketPathTooLong } from '@/slots/pool.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';

type FetchFolderInput = {
  // The name of a socket the caller will bind in the folder.
  socket?: string;
};

/**
 * Slots.FetchFolder: the folder of the machine's slot pool, which the runs of the user share with
 * the pool's holders: ACE_SLOTS_DIR, else the user's runtime folder, else a folder of the user's
 * own in the temp folder. It is not made here.
 *
 * @returns The folder's path.
 * @error `slot_pool_unusable:path_too_long`: the socket asked for does not fit in the folder.
 */
export const FetchFolder = operation({
  name: 'Slots.FetchFolder',
  validate,
  process,
});

function validate({ socket }: FetchFolderInput): string {
  const folder = slotPoolDir();

  // A socket cannot bind a longer path, and the bind would fail without saying why.
  if (socket !== undefined && !fitsSocketPath(join(folder, socket))) {
    return reject(socketPathTooLong);
  }

  return folder;
}

function process(_input: FetchFolderInput, folder: string): string {
  return folder;
}
