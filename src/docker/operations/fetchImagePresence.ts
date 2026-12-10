import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchImagePresenceInput = { docker: Pick<Docker, 'command'>; image: string };

/** Checks whether Docker can find a local image.
 * @returns Whether inspection succeeded. Only the ID is requested so missing labels cannot
 *   break the inspection template.
 */
export const FetchImagePresence = operation({
  name: 'Docker.FetchImagePresence',
  context: ({ image }: FetchImagePresenceInput) => ({ image }),

  async process({ docker, image }) {
    return processSucceeded(
      await docker.command(['image', 'inspect', '--format', '{{.Id}}', image]),
    );
  },
});
