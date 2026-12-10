import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';

type FetchVersionInput = { docker: Pick<Docker, 'command'> };

/** Asks the Docker engine for its version.
 * @returns The engine's answer: the version on its output, or why it could not tell.
 */
export const FetchVersion = operation({
  name: 'Docker.FetchVersion',

  process({ docker }: FetchVersionInput): Promise<ProcessOutcome> {
    return docker.command(['version', '--format', '{{.Server.Version}}']);
  },
});
