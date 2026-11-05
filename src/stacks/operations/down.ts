import { fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import {
  cancelTaskRuns,
  liveTaskRuns,
  recoverTaskRuns,
  withRunAdmission,
} from '@/tasks/run-owner.ts';
import { removeStandins } from '@/stacks/standins.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

// `volumes` deletes the stack's own volumes, as `docker compose down --volumes` does.
type DownInput = { context: DerivedContext; force?: boolean; volumes?: boolean };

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

  return operation<DownInput, DownOutput>('Stacks.Down', trace, ({ context, force, volumes }) =>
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
      });

      if (!removed.success) {
        return removed;
      }

      if (!processSucceeded(removed.data)) {
        report.childExitCode = removed.data.exitCode;

        return toolFailure('docker compose', 'compose_failed', removed.data);
      }

      if (before) {
        const after = await presence(before.data.present);

        if (!after.success) {
          return after;
        }

        return succeed({
          preservedVolumes: after.data.present,
          missingVolumes: [],
          deletedVolumes: after.data.absent,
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
