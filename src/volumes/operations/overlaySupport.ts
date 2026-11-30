import { rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

// An overlay volume over `base`, writing into `upper`: Docker's local driver mounts it each time
// a container uses the volume.
export async function createOverlay(
  { docker }: { docker: Docker },
  target: string,
  base: string,
  upper: string,
  labels: Record<string, string>,
): Promise<void> {
  const lower = await mountpoint({ docker }, base);
  const changes = await mountpoint({ docker }, upper);

  await createVolume({ docker }, target, [
    '--driver',
    'local',
    '--opt',
    'type=overlay',
    '--opt',
    'device=overlay',
    '--opt',
    `o=lowerdir=${lower},upperdir=${changes}/upper,workdir=${changes}/work`,
    ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
  ]);
}

async function mountpoint({ docker }: { docker: Docker }, volume: string): Promise<string> {
  const inspected = await docker.command([
    'volume',
    'inspect',
    '--format',
    '{{.Mountpoint}}',
    volume,
  ]);

  const path = inspected.stdout.trim();

  return processSucceeded(inspected) && path.startsWith('/')
    ? path
    : rejectTool('docker', 'docker_inspect_failed', inspected);
}

export async function createVolume(
  { docker }: { docker: Docker },
  name: string,
  options: string[],
): Promise<void> {
  const created = await docker.command(['volume', 'create', ...options, name]);

  if (!processSucceeded(created)) {
    rejectTool('docker', 'volume_copy_failed', created);
  }
}

export async function removeVolumes({ docker }: { docker: Docker }, names: string[]) {
  for (const name of names) {
    await tryCommand(docker, ['volume', 'rm', name]);
  }
}
