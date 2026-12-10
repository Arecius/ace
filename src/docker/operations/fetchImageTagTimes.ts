import { operation } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchImageTagTimesInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  bestEffort?: boolean;
  deadline?: number;
};

type TaggedImage = {
  tags: string[];
  tagged: number;
  created: number;
  labels: Record<string, string>;
};

/** Reads an image batch's tags, last tag times, creation times and labels.
 * @returns The described images, or null when a best-effort command could not run.
 */
export const FetchImageTagTimes = operation({
  name: 'Docker.FetchImageTagTimes',
  context: ({ ids }: FetchImageTagTimesInput) => ({ ids }),
  validate,

  process(_input, inspected) {
    return inspected;
  },
});

async function validate({ docker, ids, bestEffort, deadline }: FetchImageTagTimesInput) {
  const argv = [
    'image',
    'inspect',
    '--format',
    '{{.Id}}\t{{json .RepoTags}}\t{{json .Metadata.LastTagTime}}\t{{.Created}}\t{{json (index .Config "Labels")}}',
    ...ids,
  ];

  const outcome = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  if (!outcome) {
    return null;
  }

  // If an image disappears between listing and inspecting, Docker refuses the whole batch.
  return processSucceeded(outcome) ? outputLines(outcome.stdout).map(parseImage) : [];
}

function parseImage(line: string): TaggedImage {
  const [, tagsJson, taggedJson, created, labelsJson] = line.split('\t');

  const labels = (JSON.parse(labelsJson ?? 'null') ?? {}) as Record<string, string>;

  return {
    tags: (JSON.parse(tagsJson) ?? []) as string[],
    tagged: Date.parse(JSON.parse(taggedJson)),
    created: Date.parse(created),
    labels,
  };
}
