import { operation, reject } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { outputLines } from '@/stacks/lib/outputLines.ts';
import { buildCacheRepository } from '@/stacks/lib/buildNames.ts';
import { hasComposeNameShape } from '@/projects/lib/composeName.ts';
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

type DescribedImage = {
  id: string;
  size: string;
  tags: string[];
  labels: Record<string, string>;
};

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

  const listed = await read(docker, ['image', 'ls', '--all', '--no-trunc', '--format', '{{.ID}}']);
  const used = await imagesInUse(docker);
  const descriptions = await describeImages(docker, [...new Set(listed)]);
  const scope: PruneScope = { projectId, composeProject, repository, legacy, dryRun, used };
  const removed: PrunedImage[] = [];
  const decisions: ImageDecision[] = [];

  for (const line of descriptions) {
    const outcome = await pruneImage(docker, parseImage(line), scope);

    if (outcome.pruned) {
      removed.push(outcome.pruned);
    }

    decisions.push(outcome.decision);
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
  image: DescribedImage,
  scope: PruneScope,
): Promise<RemovalOutcome> {
  const ownership = ownershipOf(image, scope);
  const decided = await confirmStackIdle(docker, decide(image, ownership, scope), ownership);

  if (decided.decision !== 'remove') {
    return { decision: decided };
  }

  return removeImage(docker, image, decided, ownership, scope);
}

// The ids of the images any container, running or not, was made from.
async function imagesInUse(docker: Docker): Promise<Set<string>> {
  const containers = await read(docker, ['ps', '--all', '--quiet', '--no-trunc']);

  if (!containers.length) {
    return new Set();
  }

  const images = await read(docker, [
    'container',
    'inspect',
    '--format',
    '{{.Image}}',
    ...containers,
  ]);

  return new Set(images);
}

// One line per image: its id, size, tags and labels, asked of Docker in batches.
async function describeImages(docker: Docker, ids: string[]): Promise<string[]> {
  const descriptions: string[] = [];

  for (let index = 0; index < ids.length; index += 100) {
    const described = await read(docker, [
      'image',
      'inspect',
      '--format',
      '{{.Id}}\t{{.Size}}\t{{json .RepoTags}}\t{{json (index .Config "Labels")}}',
      ...ids.slice(index, index + 100),
    ]);

    descriptions.push(...described);
  }

  return descriptions;
}

function parseImage(line: string): DescribedImage {
  const [id, size, tagsJson, labelsJson] = line.split('\t');

  return {
    id,
    size,
    tags: (JSON.parse(tagsJson) ?? []) as string[],
    labels: (JSON.parse(labelsJson ?? '{}') ?? {}) as Record<string, string>,
  };
}

function ownershipOf(image: DescribedImage, scope: PruneScope): ImageOwnership {
  const { tags, labels } = image;
  const stack = labels['com.docker.compose.project'] ?? '';
  const cacheTags = tags.filter((tag) => tag.startsWith(`${scope.repository}:`));
  const owned = cacheTags.length > 0 || labels['dev.ace.project'] === scope.projectId;

  return { stack, cacheTags, owned, owner: legacyOwner(scope.projectId, stack) };
}

function decide(
  image: DescribedImage,
  ownership: ImageOwnership,
  scope: PruneScope,
): ImageDecision {
  const { id, size, tags } = image;
  const { stack, owned, owner } = ownership;
  const { composeProject, legacy, used } = scope;

  const item: ImageDecision = {
    id,
    tags,
    sizeBytes: Number(size),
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
    const command = `docker image rm ${tags.length ? tags.map(quote).join(' ') : quote(id)}`;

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

  const live = await read(docker, [
    'ps',
    '--all',
    '--quiet',
    '--filter',
    `label=com.docker.compose.project=${stack}`,
  ]);

  return live.length ? { ...item, decision: 'keep', reason: 'compose_project_in_use' } : item;
}

type RemovalOutcome = { decision: ImageDecision; pruned?: PrunedImage };

// Removes the tags that are the project's (the image itself when it has none), unless `dryRun`.
async function removeImage(
  docker: Docker,
  image: DescribedImage,
  item: ImageDecision,
  ownership: ImageOwnership,
  scope: PruneScope,
): Promise<RemovalOutcome> {
  const { id, size, tags } = image;
  const targets = tags.filter((tag) => isOwnTag(tag, scope, ownership));

  if (!tags.length && ownership.owned) {
    targets.push(id);
  }

  if (!targets.length) {
    const command = `docker image rm ${tags.map(quote).join(' ')}`;

    return { decision: { ...item, decision: 'skip', reason: 'ambiguous_owner', command } };
  }

  if (!scope.dryRun) {
    for (const tag of targets) {
      const untagged = await docker.command(['image', 'rm', tag]);

      if (!processSucceeded(untagged)) {
        return reject('image_remove_failed');
      }
    }
  }

  const sizeBytes = targets.length === tags.length || !tags.length ? Number(size) : 0;

  return { decision: item, pruned: { id, tags: targets, sizeBytes } };
}

function isOwnTag(tag: string, scope: PruneScope, ownership: ImageOwnership): boolean {
  const { projectId } = scope;
  const { stack, cacheTags, owned } = ownership;

  if (cacheTags.includes(tag)) {
    return true;
  }

  const match = /^(ace-.+-[0-9a-f]{8})-[^:]+(?::[^:]+)?$/.exec(tag);

  return (
    !!match &&
    (legacyOwner(projectId, match[1]) === 'own' ||
      (owned && match[1] === stack && hasComposeNameShape(projectId, stack)))
  );
}

// The lines Docker printed, whole.
async function read(docker: Docker, argv: string[]): Promise<string[]> {
  const result = await docker.command(argv);

  return processSucceeded(result) && !result.truncated
    ? outputLines(result.stdout)
    : reject('image_list_failed');
}

// Enumerate every split allowed by the manifest and workspace validators. A 20-character project
// slug also represents longer IDs, which cannot be recovered from Compose's label. The hash says
// only where the stack ran, not which split was used. `default` has no special prefix reservation.
function legacyOwner(project: string, stack: string): LegacyOwner {
  if (!hasComposeNameShape(project, stack)) {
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

// Docker commands shown for manual review must quote tags as shell data.
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
