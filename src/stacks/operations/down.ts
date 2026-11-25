import { attempt, fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import {
  cancelTaskRuns,
  liveTaskRuns,
  recoverTaskRuns,
  withRunAdmission,
} from '@/stacks/run-owner.ts';
import { builtImageName } from '@/stacks/shared-builds.ts';
import { removeStandins } from '@/stacks/standins.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { releaseSeeds } from '@/volumes/seed-cleanup.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';

// `volumes` deletes the stack's own volumes, as `docker compose down --volumes` does.
type DownInput = { context: DerivedContext; force?: boolean; volumes?: boolean; rmi?: 'local' };

type DownOutput = {
  preservedVolumes: string[];
  missingVolumes: string[];
  deletedVolumes: string[];
};

// Down removes containers and networks; volumes only on request, and never external ones.
const downArguments = ['down', '--remove-orphans'];

// Every volume of the stack Compose would delete: those it declares that are not external.
function ownVolumes({ composeProject }: DerivedContext, model: ComposeModel): string[] {
  return Object.entries(model.volumes)
    .filter(([, volume]) => !volume.external)
    .map(([key, volume]) => volume.name ?? `${composeProject}_${key}`);
}

function persistentVolumes(
  { manifest, composeProject }: DerivedContext,
  model: ComposeModel,
): string[] {
  return Object.entries(model.volumes)
    .filter(([key, volume]) => {
      const declared = manifest.resources.volumes[key];

      return !volume.external && (declared?.persistent ?? true);
    })
    .map(([key, volume]) => volume.name ?? `${composeProject}_${key}`);
}

export function createDown({
  compose,
  docker,
  trace,
}: {
  compose: Compose;
  docker: Docker;
  trace: Trace;
}) {
  const { report } = trace;

  // Which of these volumes exist now, and which do not.
  async function presence(
    names: string[],
  ): Promise<OperationResult<{ present: string[]; absent: string[] }>> {
    const present: string[] = [];
    const absent: string[] = [];

    for (const name of names) {
      const inspected = await docker.inspect('volume', name);

      if (!inspected.success) {
        return inspected;
      }

      (inspected.data ? present : absent).push(name);
    }

    return succeed({ present, absent });
  }

  // Read-only diagnosis: a missing persistent volume is reported, never recreated.
  async function diagnoseVolumes(names: string[]): Promise<OperationResult<DownOutput>> {
    const found = await presence(names);

    if (!found.success) {
      return found;
    }

    return succeed({
      preservedVolumes: found.data.present,
      missingVolumes: found.data.absent,
      deletedVolumes: [],
    });
  }

  return operation<DownInput, DownOutput>(
    'Stacks.Down',
    trace,
    ({ context, force, volumes, rmi }) =>
      withRunAdmission(context.composeProject, async () => {
        const prepared = await compose.prepare({ context });

        if (!prepared.success) {
          return prepared;
        }

        {
          const live = await liveTaskRuns(docker, context.composeProject);

          if (!live.success) {
            return live;
          }

          if (live.data.length && !force) {
            return fail(...live.data.map(({ task }) => `stack_task_running:${task}`));
          }

          if (force) {
            const cancelled = await cancelTaskRuns(live.data);

            if (!cancelled.success) {
              return cancelled;
            }
          }
        }

        const recovered = await removeStandins(docker, context.composeProject, report);

        if (!recovered.success) {
          return recovered;
        }

        const recoveredRuns = await recoverTaskRuns(docker, context.composeProject, report);

        if (!recoveredRuns.success) {
          return recoveredRuns;
        }

        // The volumes there before, so the result can say which ones went.
        const before = volumes ? await presence(ownVolumes(context, prepared.data.model)) : null;

        if (before && !before.success) {
          return before;
        }

        const removed = await compose.command({
          invocation: prepared.data,
          argv: volumes ? [...downArguments, '--volumes'] : downArguments,
          steps: true,
        });

        if (!removed.success) {
          return removed;
        }

        if (!processSucceeded(removed.data)) {
          report.childExitCode = removed.data.exitCode;

          return toolFailure('docker compose', 'compose_failed', removed.data);
        }

        // An overlay seed's upper volume, and a snapshot nothing uses any more, go with the volumes.
        const released = volumes
          ? await attempt(trace, () =>
              releaseSeeds(docker, {
                projectId: context.manifest.project.id,
                composeProject: context.composeProject,
              }),
            )
          : succeed([]);

        if (!released.success) {
          return released;
        }

        if (rmi) {
          const tags = Object.keys(prepared.data.model.services)
            .filter((service) => prepared.data.model.services[service].build)
            .map((service) => builtImageName(prepared.data.model, context.composeProject, service));

          for (const tag of new Set(tags)) {
            // Inspect by tag; never remove an ID or use --force. Docker atomically refuses the last
            // tag of an image a container still uses, and preserves all its other tags.
            const listed = await docker.command(['image', 'ls', '--quiet', tag]);

            if (!listed.success) {
              return listed;
            }

            if (!processSucceeded(listed.data)) {
              return toolFailure('docker', 'image_list_failed', listed.data);
            }

            if (listed.data.stdout.trim()) {
              const removedImage = await docker.command(['image', 'rm', tag]);

              if (!removedImage.success) {
                return removedImage;
              }

              if (!processSucceeded(removedImage.data)) {
                return toolFailure('docker', 'image_remove_failed', removedImage.data);
              }
            }
          }
        }

        if (before) {
          const after = await presence(before.data.present);

          if (!after.success) {
            return after;
          }

          return succeed({
            preservedVolumes: after.data.present,
            missingVolumes: [],
            deletedVolumes: [...after.data.absent, ...released.data],
          });
        }

        const diagnosed = await diagnoseVolumes(persistentVolumes(context, prepared.data.model));

        if (diagnosed.success && diagnosed.data.missingVolumes.length) {
          report.diagnostics = diagnosed.data.missingVolumes.map((volume) => ({
            id: 'volume_missing',
            volume,
          }));
        }

        return diagnosed;
      }),
  );
}
