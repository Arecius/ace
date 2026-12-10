import { Prepare } from '@/stacks/operations/prepare.ts';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createCompose, createDocker, createDockerInspection } from '@/docker/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import type { Trace } from '@/core/trace.ts';
import { Import } from '@/volumes/operations/import.ts';
import type { ImportPlan, VolumePlan } from '@/volumes/operations/plan.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Arguments } from './arguments.ts';
import type { Question } from './question.ts';
import { refuseArguments } from './refusal.ts';

type VolumeCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  question: Question;
};

function moveListing(volumes: VolumePlan[]): string {
  return volumes
    .filter((volume) => volume.source)
    .map((volume) => `  ${volume.source} -> ${volume.target}\n`)
    .join('');
}

// -f answers yes; a terminal answers yes or no; null when there is nobody to ask (a script without
// -f, or --json), which is not a no.
export async function askedToContinue(
  input: Arguments,
  question: Question,
  message: string,
): Promise<OperationResult<boolean | null>> {
  if (input.force) {
    return succeed(true);
  }

  return question(`${message}Are you sure you want to continue? [y/N]: `);
}

// `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f]`.
export async function importVolumes(command: VolumeCommand): Promise<OperationResult<unknown>> {
  const { input, context, trace, runner, signal, question } = command;

  if (!input.from) {
    return refuseArguments(trace, 'volume import needs --from <compose project of the old stack>.');
  }

  const compose = createCompose({ runner, signal });
  const prepared = await attempt(trace, () => Prepare.execute({ compose, context }));

  if (!prepared.success) {
    return prepared;
  }

  const docker = createDocker({ runner, signal });

  const request = {
    docker,
    inspection: createDockerInspection({ docker, signal }),
    composeProject: context.composeProject,
    from: input.from,
    model: prepared.data.model,
    map: input.volumeMap,
    move: input.move === true,
  };

  if (input['dry-run']) {
    return attempt(trace, () => Import.execute({ ...request, apply: false }));
  }

  const refused = await attempt(trace, () =>
    Import.execute({ ...request, apply: true, confirmed: input.force === true }),
  );

  if (refused.success || refused.errors[0].id !== 'volume_move_confirmation_required') {
    return refused;
  }

  // --move deletes the old volumes: asked first, as `workspace prune` does. A script without -f
  // gets `volume_move_confirmation_required` and the plan in the report.
  const { volumes: planned } = trace.report as { volumes: ImportPlan };

  const answer = await question(
    `Ace will copy, check, then delete each old volume:\n${moveListing(planned.volumes)}` +
      'Are you sure you want to continue? [y/N]: ',
  );

  if (!answer.success) {
    return answer;
  }

  if (answer.data === null) {
    return refused;
  }

  return answer.data
    ? attempt(trace, () => Import.execute({ ...request, apply: true, confirmed: true }))
    : fail('volume_move_declined');
}
