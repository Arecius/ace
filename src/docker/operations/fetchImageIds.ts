import { z } from 'zod';
import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, parseJson, tryCommand, unreadable } from '@/docker/lib/client.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type FetchImageIdsInput = {
  docker: Pick<Docker, 'command'>;
  images: string[];
  // Lives with an inspection Docker could not run, refused or answered unreadably: the result is
  // then null.
  bestEffort?: boolean;
};

/** Reads the IDs of local images in one inspection.
 * @returns Each image's ID, in Docker's order; null with `bestEffort` when Docker could not tell.
 * @error `docker_inspect_failed`: Docker refused the inspection, as it does when an image is not
 *   local.
 * @error `permission_denied`: Docker denied the inspection.
 * @error `docker_output_invalid`: Docker answered something that is not one ID per line.
 */
export const FetchImageIds = operation({
  name: 'Docker.FetchImageIds',
  context: ({ images }: FetchImageIdsInput) => ({ images }),
  validate,

  process(_input, ids) {
    return ids;
  },
});

async function validate(input: FetchImageIdsInput): Promise<string[] | null> {
  const { docker, images, bestEffort = false } = input;
  const argv = ['image', 'inspect', '--format', '{{json .Id}}', ...images];
  const inspected = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

  if (!inspected) {
    return null;
  }

  if (!processSucceeded(inspected)) {
    return bestEffort ? null : rejectTool('docker', 'docker_inspect_failed', inspected);
  }

  const ids = readIds(inspected);

  return ids || bestEffort ? ids : unreadable(inspected);
}

// One JSON string per line; null when a line is anything else.
function readIds(inspected: ProcessOutcome): string[] | null {
  const ids: string[] = [];

  for (const line of inspected.stdout.trim().split('\n')) {
    const parsed = z.string().min(1).safeParse(parseJson(line));

    if (!parsed.success) {
      return null;
    }

    ids.push(parsed.data);
  }

  return ids;
}
