import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';

type Detached = {
  name: string;
  network?: string;
  restart?: 'no' | 'on-failure' | 'always' | 'unless-stopped';
  labels?: Record<string, string>;
  ports?: { host: string; container: number }[];
};

type RunContainerInput = {
  docker: Pick<Docker, 'command'>;
  image: string;
  command: string[];
  detached?: Detached;
  envFile?: string;
  mounts?: { source: string; destination: string; readOnly?: boolean }[];
  deadline?: number;
  bestEffort?: boolean;
};

type RunOutcome = { outcome: ProcessOutcome; portConflict: boolean };

type RunContainerOperation = {
  execute(input: RunContainerInput & { bestEffort?: false }): Promise<RunOutcome>;
  execute(input: RunContainerInput): Promise<RunOutcome | null>;
};

/** Starts a detached container or runs a one-shot that Docker removes on exit.
 * @returns Docker's outcome with its port conflict status, or null when a best-effort command
 *   could not run.
 */
export const RunContainer = operation({
  name: 'Docker.RunContainer',
  context: ({ image, detached }: RunContainerInput) => ({ image, container: detached?.name }),
  process,
}) as RunContainerOperation;

async function process({
  docker,
  image,
  command,
  detached,
  envFile,
  mounts = [],
  deadline,
  bestEffort,
}: RunContainerInput) {
  const argv = [
    'run',
    ...(detached ? detachedArgs(detached) : ['--rm']),
    ...(envFile ? ['--env-file', envFile] : []),
    ...(detached?.ports ?? []).flatMap(({ host, container }) => ['-p', `${host}:${container}`]),
    ...mounts.flatMap(({ source, destination, readOnly }) => [
      '-v',
      `${source}:${destination}${readOnly ? ':ro' : ''}`,
    ]),
    image,
    ...command,
  ];

  const outcome = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  return outcome
    ? {
        outcome,
        portConflict: /port is already allocated|address already in use|bind:/i.test(
          outcome.stderr,
        ),
      }
    : null;
}

function detachedArgs({ name, network, restart, labels = {} }: Detached): string[] {
  return [
    '-d',
    '--name',
    name,
    ...(network === undefined ? [] : ['--network', network]),
    ...(restart ? ['--restart', restart] : []),
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
  ];
}
