import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { buildCacheRepository } from '@/stacks/shared-builds.ts';
import { composeNamePrefix } from '@/workspaces/compose-name.ts';

export type ImagesPruneInput = { projectId: string };

export type PrunedImage = { id: string; tags: string[]; sizeBytes: number };

export type ImagesPruneOutput = {
  removed: PrunedImage[];
  freedBytes: number;
  // Images left because a container uses them or the default workspace runs on them.
  kept: number;
};

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

// `ace images prune`: removes the images Ace built for this project that nothing uses. Only images
// that carry the project's build tag are considered, so an image Ace did not build is never touched.
// One stays while any container (running or stopped) uses it or while it is the default workspace's.
export function createImagesPrune({ docker, trace }: { docker: Docker; trace: Trace }) {
  async function read(argv: string[]): Promise<OperationResult<string[]>> {
    const result = await docker.command(argv);

    if (!result.success) {
      return result;
    }

    return processSucceeded(result.data)
      ? succeed(lines(result.data.stdout))
      : fail('image_list_failed');
  }

  return operation<ImagesPruneInput, ImagesPruneOutput>(
    'Images.Prune',
    trace,
    async ({ projectId }) => {
      const repository = buildCacheRepository(projectId);
      const ownPrefix = composeNamePrefix(projectId);
      const defaultPrefix = `${ownPrefix}default-`;

      const cached = await read(['image', 'ls', '--no-trunc', '--format', '{{.ID}}', repository]);

      if (!cached.success) {
        return cached;
      }

      const ids = [...new Set(cached.data)];

      if (!ids.length) {
        return succeed({ removed: [], freedBytes: 0, kept: 0 });
      }

      const containers = await read(['ps', '--all', '--quiet', '--no-trunc']);

      if (!containers.success) {
        return containers;
      }

      const used = new Set<string>();

      if (containers.data.length) {
        const images = await read([
          'container',
          'inspect',
          '--format',
          '{{.Image}}',
          ...containers.data,
        ]);

        if (!images.success) {
          return images;
        }

        images.data.forEach((id) => used.add(id));
      }

      const described = await read([
        'image',
        'inspect',
        '--format',
        '{{.Id}}\t{{.Size}}\t{{json .RepoTags}}',
        ...ids,
      ]);

      if (!described.success) {
        return described;
      }

      const images = described.data.map((line) => {
        const [id, size, tagsJson] = line.split('\t');

        return { id, size: Number(size), tags: (JSON.parse(tagsJson) ?? []) as string[] };
      });

      const unused = images.filter(
        ({ id, tags }) => !used.has(id) && !tags.some((tag) => tag.startsWith(defaultPrefix)),
      );

      const removed: PrunedImage[] = [];

      for (const { id, size, tags } of unused) {
        // Its names under this project: the build tag and each workspace's. A name another project
        // gave it stays, and so does the image.
        const own = tags.filter(
          (tag) => tag.startsWith(`${repository}:`) || tag.startsWith(ownPrefix),
        );

        for (const tag of own) {
          const untagged = await docker.command(['image', 'rm', tag]);

          if (!untagged.success) {
            return untagged;
          }

          if (!processSucceeded(untagged.data)) {
            return fail('image_remove_failed');
          }
        }

        const whole = own.length === tags.length;

        removed.push({ id, tags: own, sizeBytes: whole ? size : 0 });
      }

      return succeed({
        removed,
        freedBytes: removed.reduce((sum, image) => sum + image.sizeBytes, 0),
        kept: images.length - unused.length,
      });
    },
  );
}
