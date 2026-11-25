import { attempt } from '@/core/operation.ts';
import { join } from '@std/path';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { claimMaintenance, maintenanceHours } from '@/stacks/build-cache.ts';
import { ensurePoolDir } from '@/slots/pool.ts';

// Every build of new inputs leaves a build tag, and nothing else ever removes one: a project whose
// images change with its source would keep an image per edit. A build is unused when no copy's
// service name points at its image any more (the build tags are its only names) and Docker last
// tagged it longer ago than the setting; reusing a build tags it again, so that time is its last use.

const budgetMs = 30000;
const batchSize = 100;
// This many new images of one service inside the setting's hours is said.
const churnBuilds = 10;

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

type Build = { tags: string[]; tagged: number; created: number; service: string };

function parseBuild(line: string): Build {
  const [, tagsJson, taggedJson, created, labelsJson] = line.split('\t');
  const labels = (JSON.parse(labelsJson ?? 'null') ?? {}) as Record<string, string>;

  return {
    tags: (JSON.parse(tagsJson) ?? []) as string[],
    tagged: Date.parse(JSON.parse(taggedJson)),
    created: Date.parse(created),
    service: labels['com.docker.compose.service'] ?? '',
  };
}

// Only build tags name it and it was last tagged before `before`. Docker reports year 1 for an
// image it has no tag time for: its last use is unknown.
const unused = ({ tags, tagged }: Build, repository: string, before: number) =>
  tags.length > 0 &&
  tags.every((tag) => tag.startsWith(`${repository}:`)) &&
  tagged > 0 &&
  tagged < before;

// Best effort, launched alongside a build and joined before its owner exits, as the cache prune.
// Not finished when the budget ran out or Docker could not be read: what it removed stays removed
// and the next build goes on from there.
async function removeUnused(
  docker: Docker,
  repository: string,
  before: number,
): Promise<{ removed: number; finished: boolean; recent: Map<string, number> }> {
  const deadline = Date.now() + budgetMs;

  const listed = await attempt(null, () =>
    docker.command(
      ['image', 'ls', '--no-trunc', '--format', '{{.ID}}\t{{.Tag}}', repository],
      deadline,
    ),
  );

  if (!listed.success || !processSucceeded(listed.data)) {
    return { removed: 0, finished: false, recent: new Map() };
  }

  const ids = [...new Set(lines(listed.data.stdout).map((line) => line.split('\t')[0]))];
  // How many images each service got since `before`: an image made again and again changes with
  // the files it copies.
  const recent = new Map<string, number>();
  let removed = 0;

  for (let index = 0; index < ids.length; index += batchSize) {
    const inspected = await attempt(null, () =>
      docker.command(
        [
          'image',
          'inspect',
          '--format',
          '{{.Id}}\t{{json .RepoTags}}\t{{json .Metadata.LastTagTime}}\t{{.Created}}\t{{json (index .Config "Labels")}}',
          ...ids.slice(index, index + batchSize),
        ],
        deadline,
      ),
    );

    if (!inspected.success) {
      return { removed, finished: false, recent };
    }

    // A batch with an image another process just removed fails whole; the next run reads it again.
    const builds = processSucceeded(inspected.data)
      ? lines(inspected.data.stdout).map(parseBuild)
      : [];

    for (const { service, created } of builds) {
      if (service && created >= before) {
        recent.set(service, (recent.get(service) ?? 0) + 1);
      }
    }

    for (const { tags } of builds.filter((build) => unused(build, repository, before))) {
      // Without --force Docker refuses an image a container uses, running or stopped.
      const untagged = await attempt(null, () =>
        docker.command(['image', 'rm', ...tags], deadline),
      );

      if (!untagged.success) {
        return { removed, finished: false, recent };
      }

      removed += processSucceeded(untagged.data) ? 1 : 0;
    }
  }

  return { removed, finished: true, recent };
}

export async function pruneBuildImages(
  docker: Docker,
  dir: string,
  repository: string,
  notice: (line: string) => void,
  now = Date.now(),
): Promise<void> {
  try {
    const hours = maintenanceHours('ACE_BUILD_IMAGE_HOURS', '6', 'image', notice);

    if (hours === null) {
      return;
    }

    if (!(await ensurePoolDir(dir))) {
      notice('[build] image prune skipped: slot folder unavailable');

      return;
    }

    const name = `build-images-${repository}`;

    if (!(await claimMaintenance(dir, name, hours))) {
      return;
    }

    const { removed, finished, recent } = await removeUnused(
      docker,
      repository,
      now - hours * 3600000,
    );

    for (const [service, count] of recent) {
      if (count >= churnBuilds) {
        notice(
          `[build] ${count} images of ${service} in the last ${hours}h: it changes with the files its build copies. Mounting them instead of copying them avoids an image per edit`,
        );
      }
    }

    if (removed > 0) {
      notice(`[build] removed ${removed} build${removed === 1 ? '' : 's'} unused for ${hours}h`);
    }

    if (!finished) {
      await Deno.remove(join(dir, `${name}.stamp`)).catch(() => {});
      notice('[build] image prune did not finish; the next build goes on');
    }
  } catch {
    notice('[build] image prune failed; build continues');
  }
}

// What an image holds, apart from its id and dates: null when there is no such image.
export async function imageContent(docker: Docker, name: string): Promise<string | null> {
  const inspected = await attempt(null, () =>
    docker.command([
      'image',
      'inspect',
      '--format',
      '{{json .RootFS.Layers}}\t{{json .Config}}',
      name,
    ]),
  );

  return inspected.success && processSucceeded(inspected.data)
    ? inspected.data.stdout.trim() || null
    : null;
}
