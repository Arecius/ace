import type { NoticeSink } from '@/core/notice.ts';
import { reject, Rejection } from '@/core/operation.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import { type Docker, tryCommand } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { imageContent } from '@/stacks/buildImages.ts';
import { ListBuilds } from '@/stacks/operations/listBuilds.ts';
import { builtImageName } from '@/stacks/lib/buildNames.ts';
import type { CachedBuilds } from '@/stacks/lib/cachedBuilds.ts';

// What names and finds the images of a build: this copy's images and the project's cache.
export type BuiltImages = {
  docker: Docker;
  model: ComposeModel;
  composeProject: string;
  repository: string;
};

// The builds just made, to tag under their hash.
export type BuiltServices = {
  hashes: Map<string, string | null>;
  services: string[];
  seconds: number;
  // The cached builds before a forced build; null when the build was not forced.
  previous: CachedBuilds | null;
};

export async function tagImage(docker: Docker, source: string, target: string): Promise<void> {
  const tagged = await docker.command(['image', 'tag', source, target]);

  if (!processSucceeded(tagged)) {
    reject('image_tag_failed');
  }
}

// After a forced build a listing Docker refuses only means no older build is replaced.
export async function cachedBuildsIfListed(
  docker: Docker,
  repository: string,
): Promise<CachedBuilds | null> {
  try {
    return await ListBuilds.execute({ docker, repository });
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}

// What each service's image holds now.
export async function imageContents(
  images: BuiltImages,
  services: string[],
): Promise<Map<string, string | null>> {
  const { docker, model, composeProject } = images;
  const contents = new Map<string, string | null>();

  for (const service of services) {
    const name = builtImageName(model, composeProject, service);
    contents.set(service, await imageContent(docker, name));
  }

  return contents;
}

// A build that left an image as it was, which the user is told.
export async function reportUnchanged(
  images: BuiltImages,
  notice: NoticeSink,
  before: Map<string, string | null>,
): Promise<void> {
  const { docker, model, composeProject } = images;

  for (const [service, content] of before) {
    const name = builtImageName(model, composeProject, service);

    if (content && content === (await imageContent(docker, name))) {
      notice({ id: 'build_image_rebuilt_same', service });
    }
  }
}

export async function tagBuilt(images: BuiltImages, built: BuiltServices): Promise<void> {
  const { docker, model, composeProject, repository } = images;
  const { hashes, services, seconds, previous } = built;

  for (const service of services.filter((name) => hashes.get(name))) {
    const hash = hashes.get(service) as string;

    await tagImage(
      docker,
      builtImageName(model, composeProject, service),
      `${repository}:${hash}-${seconds}s`,
    );

    // A forced build replaces the cached one of the same inputs. The old image may still run
    // in a container, so its tag goes with --force; Docker keeps what a container uses.
    const old = previous?.get(hash);

    if (old && old.tag !== `${hash}-${seconds}s`) {
      await tryCommand(docker, ['image', 'rm', '--force', `${repository}:${old.tag}`]);
    }
  }
}
