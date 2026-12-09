import { ListImageIds } from '@/docker/operations/listImageIds.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection } from '@/docker/lib/client.ts';
import { withFolderMutex } from '@/infrastructure/localSockets.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { admissionLock } from '@/runs/lib/admission.ts';
import { Cancel } from '@/runs/operations/cancel.ts';
import { Recover } from '@/runs/operations/recover.ts';
import { RemoveStandins } from '@/runs/operations/removeStandins.ts';
import { liveRuns } from '@/runs/queries/liveRuns.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';
import { builtImageName } from '@/stacks/lib/buildNames.ts';
import { proxyRoutesOfContext } from '@/stacks/lib/proxyConfig.ts';
import {
  disconnectProxyFromStack,
  trySyncProxy,
  withProxyLock,
} from '@/stacks/operations/proxySync.ts';
import { tryRemoveSharesOfStack } from '@/stacks/operations/shareStop.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Release } from '@/volumes/operations/release.ts';
import { snapshotOwners } from '@/volumes/queries/snapshotOwners.ts';
import { type ComposeModel } from '@/docker/lib/composeModel.ts';
import type { ComposeInvocation } from '@/docker/lib/compose.ts';

// `volumes` deletes the stack's own volumes, as `docker compose down --volumes` does.
type DownInput = {
  compose: Compose;
  docker: Docker;
  inspection?: DockerInspection;
  context: DerivedContext;
  force?: boolean;
  volumes?: boolean;
  rmi?: 'local';
};

type DownOutput = {
  preservedVolumes: string[];
  missingVolumes: string[];
  deletedVolumes: string[];
  // Seed volumes Docker refused to delete with `volumes`; present only when there were some.
  volumesNotRemoved?: string[];
};

// Down removes containers and networks; volumes only on request, and never external ones.
const downArguments = ['down', '--remove-orphans'];

/**
 * Stacks.Down: removes the stack's containers and networks, and on request its own volumes and
 * built images. The tunnel clients of its shared endpoints go first. It first clears what interrupted task runs left behind, and with `force` cancels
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
 * @error `share_stop_failed`: Docker could not remove a tunnel client of a shared endpoint.
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 * @error `image_list_failed`: Docker could not list a built image.
 * @error `image_remove_failed`: Docker refused to remove a built image.
 */
export const Down = operation({
  name: 'Stacks.Down',
  process,
});

async function process(input: DownInput): Promise<DownOutput> {
  const lock = await admissionLock(slotPoolDir(), input.context.composeProject);

  return withFolderMutex(lock, () => takeDown(input));
}

// A stack that routes has the proxy leave its networks before Compose removes them, which Docker
// refuses while the proxy is on them, under the proxy lock so no sync joins it again in between.
// The proxy is synced once everything is gone, whether or not the removal ended. A stack without
// routes never touches the proxy.
async function takeDown(input: DownInput): Promise<DownOutput> {
  const { docker, inspection, context } = input;
  const invocation = await input.compose.prepare({ context });

  await endTaskRuns(docker, context, input.force);

  // A tunnel client sits on the stack's network, which Docker would refuse to remove with it on.
  if (inspection) {
    await tryRemoveSharesOfStack({ docker, inspection }, context);
  }

  try {
    return await removeStack(input, invocation);
  } finally {
    if (inspection && hasProxyRoutes(context)) {
      await trySyncProxy({ docker, inspection, workspace: context.workspaceName });
    }
  }
}

function hasProxyRoutes(context: DerivedContext): boolean {
  return proxyRoutesOfContext(context).length > 0;
}

async function removeStack(input: DownInput, invocation: ComposeInvocation): Promise<DownOutput> {
  const { docker, context, volumes, rmi } = input;
  const { model } = invocation;

  // The volumes there before, so the result can say which ones went.
  const before = volumes ? await presence(docker, ownVolumes(context, model)) : null;

  const removed = await composeDown(input, invocation);

  if (!processSucceeded(removed)) {
    return rejectTool('docker compose', 'compose_failed', removed, {
      childExitCode: removed.exitCode,
    });
  }

  // An overlay seed's upper volume, and a snapshot nothing uses any more, go with the volumes.
  const released = volumes
    ? await Release.execute({
        docker,
        projectId: context.manifest.project.id,
        own: (snapshots) => snapshotOwners(context, snapshots),
        composeProject: context.composeProject,
      })
    : { removed: [], notRemoved: [] };

  if (rmi) {
    await removeBuiltImages(docker, context, model);
  }

  if (before) {
    const after = await presence(docker, before.present);

    return {
      preservedVolumes: after.present,
      missingVolumes: [],
      deletedVolumes: [...after.absent, ...released.removed],
      ...(released.notRemoved.length ? { volumesNotRemoved: released.notRemoved } : {}),
    };
  }

  // Read-only diagnosis: a missing persistent volume is reported, never recreated.
  const found = await presence(docker, persistentVolumes(context, model));

  return {
    preservedVolumes: found.present,
    missingVolumes: found.absent,
    deletedVolumes: [],
  };
}

async function composeDown(input: DownInput, invocation: ComposeInvocation) {
  const { docker, context } = input;

  if (!hasProxyRoutes(context)) {
    return runComposeDown(input, invocation);
  }

  return withProxyLock(docker, async () => {
    await disconnectProxyFromStack(docker, context.composeProject, context.workspaceName);

    return runComposeDown(input, invocation);
  });
}

function runComposeDown({ compose, volumes }: DownInput, invocation: ComposeInvocation) {
  return compose.command({
    invocation,
    argv: volumes ? [...downArguments, '--volumes'] : downArguments,
    steps: true,
  });
}

// Refuses while a task run is live, or with `force` cancels it; then removes what dead runs left.
async function endTaskRuns(
  docker: Docker,
  context: DerivedContext,
  force?: boolean,
): Promise<void> {
  const live = await liveRuns(docker, context.composeProject);

  if (live.length && !force) {
    reject(...live.map(({ task }) => ({ id: 'stack_task_running', task })));
  }

  if (force) {
    await Cancel.execute({ runs: live });
  }

  // Both add to the pending cleanup the report already holds, as Tasks.Run's do to its notes.
  const earlier = (currentTrace().report.cleanupPending as string[] | undefined) ?? [];

  await RemoveStandins.execute({ docker, project: context.composeProject, earlier });
  await Recover.execute({ docker, project: context.composeProject, earlier });
}

// Which of these volumes exist now, and which do not.
async function presence(
  docker: Docker,
  names: string[],
): Promise<{ present: string[]; absent: string[] }> {
  const present: string[] = [];
  const absent: string[] = [];

  for (const name of names) {
    ((await InspectVolume.execute({ docker, name })) ? present : absent).push(name);
  }

  return { present, absent };
}

async function removeBuiltImages(
  docker: Docker,
  context: DerivedContext,
  model: ComposeModel,
): Promise<void> {
  const tags = Object.keys(model.services)
    .filter((service) => model.services[service].build)
    .map((service) => builtImageName(model, context.composeProject, service));

  for (const tag of new Set(tags)) {
    // Inspect by tag; never remove an ID or use --force. Docker atomically refuses the last
    // tag of an image a container still uses, and preserves all its other tags.
    const listed = await ListImageIds.execute({ docker, selection: { reference: tag } });

    if (!processSucceeded(listed.outcome)) {
      rejectTool('docker', 'image_list_failed', listed.outcome);
    }

    if (listed.ids.length) {
      const removedImage = await RemoveImages.execute({ docker, ids: [tag], output: 'outcome' });

      if (!processSucceeded(removedImage)) {
        rejectTool('docker', 'image_remove_failed', removedImage);
      }
    }
  }
}

// A missing persistent volume as a diagnostic of the report, beside the result that lists it.
export function missingVolumeDiagnostics(
  missing: string[],
): { id: 'volume_missing'; volume: string }[] {
  return missing.map((volume) => ({ id: 'volume_missing', volume }));
}

// Every volume of the stack Compose would delete: those it declares that are not external.
function ownVolumes({ composeProject }: DerivedContext, model: ComposeModel): string[] {
  return Object.entries(model.volumes)
    .filter(([, volume]) => !volume.external)
    .map(([key, volume]) => volume.name ?? `${composeProject}_${key}`);
}

function isPersistent(manifest: DerivedContext['manifest'], key: string): boolean {
  return manifest.resources.volumes[key]?.persistent ?? true;
}

function persistentVolumes(context: DerivedContext, model: ComposeModel): string[] {
  const { manifest, composeProject } = context;

  return Object.entries(model.volumes)
    .filter(([key, volume]) => !volume.external && isPersistent(manifest, key))
    .map(([key, volume]) => volume.name ?? `${composeProject}_${key}`);
}
