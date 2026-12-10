import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';

type FetchComposeVersionInput = { docker: Pick<Docker, 'command'> };

/** Asks Docker Compose for its version.
 * @returns Compose's answer: the version on its output, or why it could not tell.
 */
export const FetchComposeVersion = operation({
  name: 'Docker.FetchComposeVersion',

  process({ docker }: FetchComposeVersionInput): Promise<ProcessOutcome> {
    return docker.command(['compose', 'version', '--short']);
  },
});
