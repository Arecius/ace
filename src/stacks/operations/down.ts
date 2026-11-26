import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import {
  cancelTaskRuns,
  liveTaskRuns,
  recoverTaskRuns,
  withRunAdmission,
} from '@/stacks/run-owner.ts';
import { builtImageName } from '@/stacks/lib/build-names.ts';
import { removeStandins } from '@/stacks/standins.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { createRelease } from '@/volumes/operations/release.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';

// `volumes` deletes the stack's own volumes, as `docker compose down --volumes` does.
type DownInput = { context: DerivedContext; force?: boolean; volumes?: boolean; rmi?: 'local' };

type DownOutput = {
  preservedVolumes: string[];
  missingVolumes: string[];
  deletedVolumes: string[];
  // Seed volumes Docker refused to delete with `volumes`; present only when there were some.
  volumesNotRemoved?: string[];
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

/**
 * Stacks.Down: removes the stack's containers and networks, and on request its own volumes and
 * built images. It first clears what interrupted task runs left behind, and with `force` cancels
 * the live ones. Everything runs under the workspace's run admission, the refusals too, so no
 * task run can start in between.
 *
 * @returns The stack's volumes kept, missing and deleted.
 * @error `stack_task_running` (`task`): a task run of this workspace is live and `force` was not
 *   given; one per run.
 * @error `run_owner_invalid`: a record of a task run cannot be trusted.
 * @error `docker_inspect_failed`: Docker could not list the task containers.
 * @error `cleanup_incomplete`: leftovers of a task run could not be removed (the fields
 *   `cleanupComplete` and `cleanupPending` say which), or a cancelled run did not end in time
 *   (with `stack_task_cancel_timeout` (`task`) per run).
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 * @error `image_list_failed`: Docker could not list a built image.
 * @error `image_remove_failed`: Docker refused to remove a built image.
 */
export function createDown({
  compose,
  docker,
  trace,
}: {
  compose: Compose;
  docker: Docker;
  trace: Trace;
}) {
  const Release = createRelease({ docker, trace });

  return operation({
    name: 'Stacks.Down',
    trace,

    process: ({ context, force, volumes, rmi }: DownInput): Promise<DownOutput> =>
      withRunAdmission(context.composeProject, async () => {
        const invocation = await compose.prepare({ context });
        const { model } = invocation;

        await endTaskRuns(context, force);

        // The volumes there before, so the result can say which ones went.
        const before = volumes ? await presence(ownVolumes(context, model)) : null;

        const removed = await compose.command({
          invocation,
          argv: volumes ? [...downArguments, '--volumes'] : downArguments,
          steps: true,
        });

        if (!processSucceeded(removed)) {
          return rejectTool('docker compose', 'compose_failed', removed, {
            childExitCode: removed.exitCode,
          });
        }

        // An overlay seed's upper volume, and a snapshot nothing uses any more, go with the volumes.
        const released = volumes
          ? await Release.execute({
              projectId: context.manifest.project.id,
              composeProject: context.composeProject,
            })
          : { removed: [], notRemoved: [] };

        if (rmi) {
          await removeBuiltImages(context, model);
        }

        if (before) {
          const after = await presence(before.present);

          return {
            preservedVolumes: after.present,
            missingVolumes: [],
            deletedVolumes: [...after.absent, ...released.removed],
            ...(released.notRemoved.length ? { volumesNotRemoved: released.notRemoved } : {}),
          };
        }

        // Read-only diagnosis: a missing persistent volume is reported, never recreated.
        const found = await presence(persistentVolumes(context, model));

        return {
          preservedVolumes: found.present,
          missingVolumes: found.absent,
          deletedVolumes: [],
        };
      }),
  });

  // Refuses while a task run is live, or with `force` cancels it; then removes what dead runs left.
  async function endTaskRuns(context: DerivedContext, force?: boolean): Promise<void> {
    const live = await liveTaskRuns(docker, context.composeProject);

    if (live.length && !force) {
      reject(...live.map(({ task }) => ({ id: 'stack_task_running', task })));
    }

    if (force) {
      await cancelTaskRuns(live);
    }

    // Both add to the pending cleanup the report already holds, as Tasks.Run's do to its notes.
    const earlier = (trace.report.cleanupPending as string[] | undefined) ?? [];

    await removeStandins(docker, context.composeProject, earlier);
    await recoverTaskRuns(docker, context.composeProject, earlier);
  }

  // Which of these volumes exist now, and which do not.
  async function presence(names: string[]): Promise<{ present: string[]; absent: string[] }> {
    const present: string[] = [];
    const absent: string[] = [];

    for (const name of names) {
      ((await docker.inspect('volume', name)) ? present : absent).push(name);
    }

    return { present, absent };
  }

  async function removeBuiltImages(context: DerivedContext, model: ComposeModel): Promise<void> {
    const tags = Object.keys(model.services)
      .filter((service) => model.services[service].build)
      .map((service) => builtImageName(model, context.composeProject, service));

    for (const tag of new Set(tags)) {
      // Inspect by tag; never remove an ID or use --force. Docker atomically refuses the last
      // tag of an image a container still uses, and preserves all its other tags.
      const listed = await docker.command(['image', 'ls', '--quiet', tag]);

      if (!processSucceeded(listed)) {
        rejectTool('docker', 'image_list_failed', listed);
      }

      if (listed.stdout.trim()) {
        const removedImage = await docker.command(['image', 'rm', tag]);

        if (!processSucceeded(removedImage)) {
          rejectTool('docker', 'image_remove_failed', removedImage);
        }
      }
    }
  }
}
