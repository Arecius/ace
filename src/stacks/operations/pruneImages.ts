import { FetchImageSizes, type SizedImage } from '@/docker/operations/fetchImageSizes.ts';
import { FetchContainerImages } from '@/docker/operations/fetchContainerImages.ts';
import { FetchImageRemovalCommand } from '@/docker/operations/fetchImageRemovalCommand.ts';
import { ListContainerIdsByLabel } from '@/docker/operations/listContainerIdsByLabel.ts';
import { ListContainerIds } from '@/docker/operations/listContainerIds.ts';
import { ListImageIds } from '@/docker/operations/listImageIds.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { operation, reject } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';
import { ManifestSchema } from '@/projects/projects.ts';
import { buildCacheRepository } from '@/stacks/lib/buildNames.ts';
import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';
import { WorkspaceMarkerSchema } from '@/projects/marker.ts';

export type PruneImagesInput = {
  docker: Docker;
  projectId: string;
  composeProject: string;
  legacy?: boolean;
  dryRun?: boolean;
};

export type PrunedImage = { id: string; tags: string[]; sizeBytes: number };

export type ImageDecision = {
  id: string;
  tags: string[];
  sizeBytes: number;
  decision: 'remove' | 'keep' | 'skip';
  reason: string;
  command?: string;
};

export type PruneImagesOutput = {
  removed: PrunedImage[];
  freedBytes: number;
  kept: number;
  dryRun: boolean;
  decisions: ImageDecision[];
};

type LegacyOwner = 'own' | 'foreign' | 'ambiguous';

// What decides an image's fate for one project and stack.
type PruneScope = {
  projectId: string;
  composeProject: string;
  repository: string;
  legacy: boolean;
  dryRun: boolean;
  used: Set<string>;
};

type ImageOwnership = {
  stack: string;
  cacheTags: string[];
  owned: boolean;
  owner: LegacyOwner;
};

/**
 * Stacks.PruneImages: removes the project's images no container uses: its cached builds and, on
 * request, the images of its older stacks. With `dryRun` it only says what it would do.
 *
 * @returns The images removed, the bytes freed, how many were kept and the decision per image.
 * @error `image_list_failed`: Docker could not list or describe images or containers, or its
 *   answer was cut.
 * @error `image_remove_failed`: Docker refused to remove an image.
 */
export const PruneImages = operation({
  name: 'Stacks.PruneImages',
  process,
});

async function process(input: PruneImagesInput): Promise<PruneImagesOutput> {
  const { docker, projectId, composeProject, legacy = false, dryRun = false } = input;
  const repository = buildCacheRepository(projectId);

  const listed = await ListImageIds.execute({ docker, selection: { all: true } });
  requireWholeListing(listed.outcome);
  const used = await imagesInUse(docker);
  const descriptions = await describeImages(docker, [...new Set(listed.ids)]);
  const scope: PruneScope = { projectId, composeProject, repository, legacy, dryRun, used };
  const removed: PrunedImage[] = [];
  const decisions: ImageDecision[] = [];

  for (const batch of descriptions) {
    for (const image of batch) {
      const outcome = await pruneImage(docker, image, scope);

      if (outcome.pruned) {
        removed.push(outcome.pruned);
      }

      decisions.push(outcome.decision);
    }
  }

  return {
    removed,
    freedBytes: dryRun ? 0 : removed.reduce((sum, image) => sum + image.sizeBytes, 0),
    kept: decisions.filter(({ decision }) => decision !== 'remove').length,
    dryRun,
    decisions,
  };
}

async function pruneImage(
  docker: Docker,
  image: SizedImage,
  scope: PruneScope,
): Promise<RemovalOutcome> {
  const ownership = await ownershipOf(image, scope);
  const decided = await confirmStackIdle(docker, await decide(image, ownership, scope), ownership);

  if (decided.decision !== 'remove') {
    return { decision: decided };
  }

  return removeImage(docker, image, decided, ownership, scope);
}

// The ids of the images any container, running or not, was made from.
async function imagesInUse(docker: Docker): Promise<Set<string>> {
  const containers = await ListContainerIds.execute({ docker, all: true, noTrunc: true });

  requireWholeListing(containers.outcome);

  if (!containers.ids.length) {
    return new Set();
  }

  const { outcome, images } = await FetchContainerImages.execute({ docker, ids: containers.ids });

  requireWholeListing(outcome);

  return new Set(images);
}

async function describeImages(docker: Docker, ids: string[]): Promise<Iterable<SizedImage>[]> {
  const descriptions: Iterable<SizedImage>[] = [];

  for (let index = 0; index < ids.length; index += 100) {
    const { outcome, images } = await FetchImageSizes.execute({
      docker,
      ids: ids.slice(index, index + 100),
    });

    requireWholeListing(outcome);
    descriptions.push(images);
  }

  return descriptions;
}

async function ownershipOf(image: SizedImage, scope: PruneScope): Promise<ImageOwnership> {
  const { tags, labels } = image;
  const stack = labels['com.docker.compose.project'] ?? '';
  const cacheTags = tags.filter((tag) => tag.startsWith(`${scope.repository}:`));
  const owned = cacheTags.length > 0 || labels['dev.ace.project'] === scope.projectId;

  return { stack, cacheTags, owned, owner: await legacyOwner(scope.projectId, stack) };
}

async function decide(
  image: SizedImage,
  ownership: ImageOwnership,
  scope: PruneScope,
): Promise<ImageDecision> {
  const { id, sizeBytes, tags } = image;
  const { stack, owned, owner } = ownership;
  const { composeProject, legacy, used } = scope;

  const item: ImageDecision = {
    id,
    tags,
    sizeBytes,
    decision: 'keep',
    reason: 'foreign_owner',
  };

  if (used.has(id)) {
    return { ...item, reason: 'container_in_use' };
  }

  if (tags.some((tag) => tag.startsWith(`${composeProject}-`)) || stack === composeProject) {
    return { ...item, reason: 'own_default' };
  }

  if (!owned && owner === 'ambiguous') {
    const command = await FetchImageRemovalCommand.execute({
      references: tags.length ? tags : [id],
    });

    return { ...item, decision: 'skip', reason: 'ambiguous_owner', command };
  }

  if (!owned && owner === 'own' && !legacy) {
    return { ...item, decision: 'skip', reason: 'legacy_opt_in_required' };
  }

  if (owned || (legacy && owner === 'own')) {
    // A label-only image must have no containers left in its Compose project. Containers using
    // another image still establish that this is a live stack; checked before removal.
    return { ...item, decision: 'remove', reason: owned ? 'unused_build' : 'unused_legacy' };
  }

  return item;
}

// A label-only image goes only when no container is left in its Compose project.
async function confirmStackIdle(
  docker: Docker,
  item: ImageDecision,
  ownership: ImageOwnership,
): Promise<ImageDecision> {
  const { stack, owned } = ownership;

  if (item.decision !== 'remove' || owned || !stack) {
    return item;
  }

  const live = await ListContainerIdsByLabel.execute({
    docker,
    labels: [`com.docker.compose.project=${stack}`],
    output: 'outcome',
  });

  requireWholeListing(live.outcome);

  return live.ids.length ? { ...item, decision: 'keep', reason: 'compose_project_in_use' } : item;
}

type RemovalOutcome = { decision: ImageDecision; pruned?: PrunedImage };

// Removes the tags that are the project's (the image itself when it has none), unless `dryRun`.
async function removeImage(
  docker: Docker,
  image: SizedImage,
  item: ImageDecision,
  ownership: ImageOwnership,
  scope: PruneScope,
): Promise<RemovalOutcome> {
  const { id, tags } = image;
  const targets: string[] = [];

  for (const tag of tags) {
    if (await isOwnTag(tag, scope, ownership)) {
      targets.push(tag);
    }
  }

  if (!tags.length && ownership.owned) {
    targets.push(id);
  }

  if (!targets.length) {
    const command = await FetchImageRemovalCommand.execute({ references: tags });

    return { decision: { ...item, decision: 'skip', reason: 'ambiguous_owner', command } };
  }

  if (!scope.dryRun) {
    for (const tag of targets) {
      const untagged = await RemoveImages.execute({ docker, ids: [tag], output: 'outcome' });

      if (!processSucceeded(untagged)) {
        return reject('image_remove_failed');
      }
    }
  }

  const sizeBytes = targets.length === tags.length || !tags.length ? image.sizeBytes : 0;

  return { decision: item, pruned: { id, tags: targets, sizeBytes } };
}

async function isOwnTag(
  tag: string,
  scope: PruneScope,
  ownership: ImageOwnership,
): Promise<boolean> {
  const { projectId } = scope;
  const { stack, cacheTags, owned, owner } = ownership;

  if (cacheTags.includes(tag)) {
    return true;
  }

  const match = /^(ace-.+-[0-9a-f]{8})-[^:]+(?::[^:]+)?$/.exec(tag);

  if (!match) {
    return false;
  }

  if (match[1] === stack) {
    return owner === 'own' || (owned && owner === 'ambiguous');
  }

  return (await legacyOwner(projectId, match[1])) === 'own';
}

function requireWholeListing(outcome: ProcessOutcome): void {
  if (!processSucceeded(outcome) || outcome.truncated) {
    reject('image_list_failed');
  }
}

// Enumerate every split allowed by the manifest and workspace validators. A 20-character project
// slug also represents longer IDs, which cannot be recovered from Compose's label. The hash says
// only where the stack ran, not which split was used. `default` has no special prefix reservation.
async function legacyOwner(project: string, stack: string): Promise<LegacyOwner> {
  const { workspacePart } = await FetchComposeNameMatch.execute({ project, stack });

  if (workspacePart === null) {
    return 'foreign';
  }

  const stem = stack.slice(4, -9);
  const owners = new Set<string>();
  let truncated = false;

  for (let index = 1; index < stem.length; index += 1) {
    if (stem[index] === '-') {
      const id = stem.slice(0, index);
      const workspace = stem.slice(index + 1);

      const validWorkspace =
        workspace === 'default' ||
        WorkspaceMarkerSchema.shape.workspace.safeParse(workspace).success;

      if (
        id.length <= 20 &&
        workspace.length <= 20 &&
        ManifestSchema.shape.project.shape.id.safeParse(id).success &&
        validWorkspace
      ) {
        owners.add(id);
        truncated ||= id.length === 20;
      }
    }
  }

  return truncated || owners.size !== 1 || !owners.has(project) ? 'ambiguous' : 'own';
}
