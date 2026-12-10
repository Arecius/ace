import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';

export type RunHelperContainerInput = {
  docker: Pick<Docker, 'command'>;
  image: string;
  mounts: { volume: string; destination: string; readOnly?: boolean }[];
  script: string;
  deadlineMs?: number;
};

// Exit code reserved for a probe that cannot run here and can be skipped.
export const probeUnavailableExit = 75;

/** Runs a script as root in a throwaway container with no network.
 * @returns The script's output and exit status for the caller to interpret.
 */
export const RunHelperContainer = operation({
  name: 'Docker.RunHelperContainer',
  context: ({ image }: RunHelperContainerInput) => ({ image }),
  process,
});

function process({
  docker,
  image,
  mounts,
  script,
  deadlineMs = 60000,
}: RunHelperContainerInput): Promise<ProcessOutcome> {
  return docker.command(
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      '0',
      '--entrypoint',
      'sh',
      ...mounts.flatMap(({ volume, destination, readOnly }) => [
        '-v',
        `${volume}:${destination}${readOnly ? ':ro' : ''}`,
      ]),
      image,
      '-c',
      script,
    ],
    Date.now() + deadlineMs,
  );
}
