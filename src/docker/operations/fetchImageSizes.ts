import { operation } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchImageSizesInput = { docker: Pick<Docker, 'command'>; ids: string[] };

export type SizedImage = {
  id: string;
  sizeBytes: number;
  tags: string[];
  labels: Record<string, string>;
};

/** Reads sizes, tags and labels for a batch of images.
 * @returns Docker's outcome and the described images when the output is whole.
 */
export const FetchImageSizes = operation({
  name: 'Docker.FetchImageSizes',
  context: ({ ids }: FetchImageSizesInput) => ({ ids }),
  validate,

  process(_input, described) {
    return described;
  },
});

async function validate({ docker, ids }: FetchImageSizesInput) {
  const outcome = await docker.command([
    'image',
    'inspect',
    '--format',
    '{{.Id}}\t{{.Size}}\t{{json .RepoTags}}\t{{json (index .Config "Labels")}}',
    ...ids,
  ]);

  const images =
    processSucceeded(outcome) && !outcome.truncated ? describe(outputLines(outcome.stdout)) : [];

  return { outcome, images };
}

// The caller checks the whole batch list before acting, then reads each description in order.
function* describe(lines: string[]): Iterable<SizedImage> {
  for (const line of lines) {
    yield parseImage(line);
  }
}

function parseImage(line: string): SizedImage {
  const [id, size, tagsJson, labelsJson] = line.split('\t');

  return {
    id,
    sizeBytes: Number(size),
    tags: (JSON.parse(tagsJson) ?? []) as string[],
    labels: (JSON.parse(labelsJson ?? '{}') ?? {}) as Record<string, string>,
  };
}
