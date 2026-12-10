import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchVolumeSizesInput = { docker: Pick<Docker, 'command'> };

// Docker measures every volume on the machine for this: 17 s with 600 of them.
const volumeSizeDeadlineMs = 30000;

/** Measures the space each volume uses on disk.
 * @returns Sizes by volume name as Docker reports them, omitting unavailable sizes.
 */
export const FetchVolumeSizes = operation({
  name: 'Docker.FetchVolumeSizes',
  process,
});

async function process({ docker }: FetchVolumeSizesInput): Promise<Map<string, string>> {
  const outcome = await tryCommand(
    docker,
    [
      'system',
      'df',
      '--verbose',
      '--format',
      '{{range .Volumes}}{{.Name}}{{"\\t"}}{{.Size}}{{println}}{{end}}',
    ],
    Date.now() + volumeSizeDeadlineMs,
  );

  if (!outcome || !processSucceeded(outcome)) {
    return new Map();
  }

  return new Map(
    outcome.stdout
      .split('\n')
      .map((line) => line.trim().split('\t'))
      .filter(([, size]) => size && size !== 'N/A')
      .map(([name, size]) => [name, size]),
  );
}
