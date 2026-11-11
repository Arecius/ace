import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { buildCacheRepository } from '@/stacks/shared-builds.ts';
import { hasComposeNameShape } from '@/workspaces/compose-name.ts';
import { WorkspaceMarkerSchema } from '@/workspaces/marker.ts';

export type ImagesPruneInput = {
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

export type ImagesPruneOutput = {
  removed: PrunedImage[];
  freedBytes: number;
  kept: number;
  dryRun: boolean;
  decisions: ImageDecision[];
};

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

// Enumerate every split allowed by the manifest and workspace validators. A 20-character project
// slug also represents longer IDs, which cannot be recovered from Compose's label. The hash says
// only where the stack ran, not which split was used. `default` has no special prefix reservation.
function legacyOwner(project: string, stack: string): 'own' | 'foreign' | 'ambiguous' {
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
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function createImagesPrune({ docker, trace }: { docker: Docker; trace: Trace }) {
  async function read(argv: string[]): Promise<OperationResult<string[]>> {
    const result = await docker.command(argv);

    if (!result.success) {
      return result;
    }

    return processSucceeded(result.data) && !result.data.truncated
      ? succeed(lines(result.data.stdout))
      : fail('image_list_failed');
  }

  return operation<ImagesPruneInput, ImagesPruneOutput>(
    'Images.Prune',
    trace,
    async ({ projectId, composeProject, legacy = false, dryRun = false }) => {
      const repository = buildCacheRepository(projectId);
      const listed = await read(['image', 'ls', '--all', '--no-trunc', '--format', '{{.ID}}']);

      if (!listed.success) {
        return listed;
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

      const descriptions: string[] = [];
      const ids = [...new Set(listed.data)];

      for (let index = 0; index < ids.length; index += 100) {
        const described = await read([
          'image',
          'inspect',
          '--format',
          '{{.Id}}\t{{.Size}}\t{{json .RepoTags}}\t{{json (index .Config "Labels")}}',
          ...ids.slice(index, index + 100),
        ]);

        if (!described.success) {
          return described;
        }

        descriptions.push(...described.data);
      }

      const removed: PrunedImage[] = [];
      const decisions: ImageDecision[] = [];

      for (const line of descriptions) {
        const [id, size, tagsJson, labelsJson] = line.split('\t');
        const tags = (JSON.parse(tagsJson) ?? []) as string[];
        const labels = (JSON.parse(labelsJson ?? '{}') ?? {}) as Record<string, string>;
        const stack = labels['com.docker.compose.project'] ?? '';
        const cacheTags = tags.filter((tag) => tag.startsWith(`${repository}:`));
        const owned = cacheTags.length > 0 || labels['dev.ace.project'] === projectId;
        const owner = legacyOwner(projectId, stack);

        const ownTags = tags.filter((tag) => {
          if (cacheTags.includes(tag)) {
            return true;
          }

          const match = /^(ace-.+-[0-9a-f]{8})-[^:]+(?::[^:]+)?$/.exec(tag);

          return (
            !!match &&
            (legacyOwner(projectId, match[1]) === 'own' ||
              (owned && match[1] === stack && hasComposeNameShape(projectId, stack)))
          );
        });

        const item: ImageDecision = {
          id,
          tags,
          sizeBytes: Number(size),
          decision: 'keep',
          reason: 'foreign_owner',
        };

        if (used.has(id)) {
          item.reason = 'container_in_use';
        } else if (
          tags.some((tag) => tag.startsWith(`${composeProject}-`)) ||
          stack === composeProject
        ) {
          item.reason = 'own_default';
        } else if (!owned && owner === 'ambiguous') {
          item.decision = 'skip';
          item.reason = 'ambiguous_owner';
          item.command = `docker image rm ${tags.length ? tags.map(quote).join(' ') : quote(id)}`;
        } else if (!owned && owner === 'own' && !legacy) {
          item.decision = 'skip';
          item.reason = 'legacy_opt_in_required';
        } else if (owned || (legacy && owner === 'own')) {
          // A label-only image must have no containers left in its Compose project. Containers using
          // another image still establish that this is a live stack; checked below before removal.
          item.decision = 'remove';
          item.reason = owned ? 'unused_build' : 'unused_legacy';
        }

        if (item.decision === 'remove' && !owned && stack) {
          const live = await read([
            'ps',
            '--all',
            '--quiet',
            '--filter',
            `label=com.docker.compose.project=${stack}`,
          ]);

          if (!live.success) {
            return live;
          }

          if (live.data.length) {
            item.decision = 'keep';
            item.reason = 'compose_project_in_use';
          }
        }

        if (item.decision === 'remove') {
          const targets = [...ownTags];

          if (!tags.length && owned) {
            targets.push(id);
          }

          if (!targets.length) {
            item.decision = 'skip';
            item.reason = 'ambiguous_owner';
            item.command = `docker image rm ${tags.map(quote).join(' ')}`;
          } else {
            if (!dryRun) {
              for (const tag of targets) {
                const untagged = await docker.command(['image', 'rm', tag]);

                if (!untagged.success) {
                  return untagged;
                }

                if (!processSucceeded(untagged.data)) {
                  return fail('image_remove_failed');
                }
              }
            }

            removed.push({
              id,
              tags: targets,
              sizeBytes: targets.length === tags.length || !tags.length ? Number(size) : 0,
            });
          }
        }

        decisions.push(item);
      }

      return succeed({
        removed,
        freedBytes: dryRun ? 0 : removed.reduce((sum, image) => sum + image.sizeBytes, 0),
        kept: decisions.filter(({ decision }) => decision !== 'remove').length,
        dryRun,
        decisions,
      });
    },
  );
}
