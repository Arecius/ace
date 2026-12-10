import { operation } from '@/core/operation.ts';
import { hostEnvironment, type ProcessRunner } from '@/infrastructure/process/request.ts';
import { runDocker } from '@/infrastructure/process/supervisor.ts';

type RunCleanupContainerInput = {
  runner: ProcessRunner;
  signal: AbortSignal;
  deadline: number;
  name: string;
  image: string;
  folder: string;
  destination: string;
  labels: Record<string, string>;
  script: string;
};

/** Runs a short-lived, networkless filesystem cleanup helper with a single writable bind.
 * @returns The supervised process's output and exit status.
 */
export const RunCleanupContainer = operation({
  name: 'Docker.RunCleanupContainer',
  context: ({ name }: RunCleanupContainerInput) => ({ name }),
  process,
});

function process({
  runner,
  signal,
  deadline,
  name,
  image,
  folder,
  destination,
  labels,
  script,
}: RunCleanupContainerInput) {
  return runDocker(runner, {
    argv: [
      'run',
      '--rm',
      '--name',
      name,
      '--pull=missing',
      '--network',
      'none',
      '--user',
      '0:0',
      '--read-only',
      '--cap-drop=ALL',
      '--cap-add=DAC_OVERRIDE',
      '--cap-add=FOWNER',
      '--security-opt=no-new-privileges',
      '--pids-limit=32',
      '--memory=32m',
      '--cpus=0.5',
      ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
      '--mount',
      `type=bind,src=${folder},dst=${destination},bind-recursive=disabled,bind-propagation=rprivate`,
      '--entrypoint',
      '/bin/sh',
      image,
      '-c',
      script,
    ],
    cwd: folder,
    env: hostEnvironment(),
    stdin: 'closed',
    output: 'capture',
    timeoutMs: Math.max(1, deadline - Date.now()),
    signal,
  });
}
