import { operation } from '@/core/operation.ts';
import { removeVolumeArgs } from '@/docker/lib/removeVolumeArgs.ts';

type FetchVolumeRemovalCommandInput = { name: string };

/** Obtains the command a user can run to remove a volume.
 * @returns The command as text.
 */
export const FetchVolumeRemovalCommand = operation({
  name: 'Docker.FetchVolumeRemovalCommand',
  context: ({ name }: FetchVolumeRemovalCommandInput) => ({ name }),

  process({ name }) {
    return ['docker', ...removeVolumeArgs(name)].join(' ');
  },
});
