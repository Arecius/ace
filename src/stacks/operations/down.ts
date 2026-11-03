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

type DownInput = { context: DerivedContext; force?: boolean };

type DownOutput = { preservedVolumes: string[]; missingVolumes: string[] };

// Down removes containers and networks only. Volumes are never passed -v/--volumes.
const downArguments = ['down', '--remove-orphans'];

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

  // Read-only diagnosis: a missing persistent volume is reported, never recreated.
  async function diagnoseVolumes(names: string[]): Promise<OperationResult<DownOutput>> {
    const preservedVolumes: string[] = [];
    const missingVolumes: string[] = [];

    for (const name of names) {
      const inspected = await docker.inspect('volume', name);

      if (!inspected.success) {
        return inspected;
      }

      if (inspected.data) {
        preservedVolumes.push(name);
      } else {
        missingVolumes.push(name);
      }
    }

    return succeed({ preservedVolumes, missingVolumes });
  }

  return operation<DownInput, DownOutput>('Stacks.Down', trace, ({ context, force }) =>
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

      const removed = await compose.command({ invocation: prepared.data, argv: downArguments });

      if (!removed.success) {
        return removed;
      }

      if (!processSucceeded(removed.data)) {
        report.childExitCode = removed.data.exitCode;

        return toolFailure('docker compose', 'compose_failed', removed.data);
      }

      const volumes = await diagnoseVolumes(persistentVolumes(context, prepared.data.model));

      if (volumes.success && volumes.data.missingVolumes.length) {
        report.diagnostics = volumes.data.missingVolumes.map((volume) => ({
          id: 'volume_missing',
          volume,
        }));
      }

      return volumes;
    }),
  );
}
