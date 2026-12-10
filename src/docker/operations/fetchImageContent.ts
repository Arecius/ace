import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchImageContentInput = {
  docker: Pick<Docker, 'command'>;
  name: string;
  bestEffort?: boolean;
};

/** Reads the image's layers and configuration for comparison.
 * @returns An opaque description of the contents, or null if Docker could not supply it.
 */
export const FetchImageContent = operation({
  name: 'Docker.FetchImageContent',
  context: ({ name }: FetchImageContentInput) => ({ name }),
  validate,

  process(_input, content): string | null {
    return content;
  },
});

async function validate({ docker, name, bestEffort }: FetchImageContentInput) {
  const argv = ['image', 'inspect', '--format', '{{json .RootFS.Layers}}\t{{json .Config}}', name];
  const outcome = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

  return outcome && processSucceeded(outcome) ? outcome.stdout.trim() || null : null;
}
