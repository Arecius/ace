import { z } from 'zod';
import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, parseJson, unreadable } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchEngineCapacityInput = { docker: Pick<Docker, 'command'> };

const CapacitySchema = z.strictObject({
  cpus: z.number().int().positive(),
  memoryBytes: z.number().int().positive(),
});

export type EngineCapacity = z.infer<typeof CapacitySchema>;

/** Reads the Docker engine's capacity.
 * @returns The engine's CPU count and memory in bytes.
 * @error `docker_info_failed`: the engine refused the request.
 * @error `permission_denied`: the engine denied access.
 * @error `docker_output_invalid`: the engine returned incomplete or invalid capacity.
 */
export const FetchEngineCapacity = operation({
  name: 'Docker.FetchEngineCapacity',
  validate,

  process(_input, capacity) {
    return capacity;
  },
});

async function validate({ docker }: FetchEngineCapacityInput): Promise<EngineCapacity> {
  const outcome = await docker.command([
    'info',
    '--format',
    '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}}}',
  ]);

  if (!processSucceeded(outcome)) {
    rejectTool('docker', 'docker_info_failed', outcome);
  }

  const parsed = CapacitySchema.safeParse(parseJson(outcome.stdout));

  return parsed.success ? parsed.data : unreadable(outcome);
}
