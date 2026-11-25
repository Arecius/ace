import { attempt, fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createImport } from '@/volumes/operations/import.ts';
import type { VolumePlan } from '@/volumes/operations/plan.ts';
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

// -f answers yes; a script without -f (or with --json) gets no.
export async function askedToContinue(
  input: Arguments,
  question: Question,
  message: string,
): Promise<OperationResult<boolean>> {
  if (input.force) {
    return succeed(true);
  }

  const answer = await question(`${message}Are you sure you want to continue? [y/N]: `);

  return answer.success ? succeed(answer.data === true) : answer;
}

// `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f]`.
export async function importVolumes({
  input,
  context,
  trace,
  runner,
  signal,
  question,
}: VolumeCommand): Promise<OperationResult<unknown>> {
  if (!input.from) {
    return refuseArguments(trace, 'volume import needs --from <compose project of the old stack>.');
  }

  const compose = createCompose({ runner, signal, trace });
  const prepared = await attempt(trace, () => compose.prepare({ context }));

  if (!prepared.success) {
    return prepared;
  }

  const docker = createDocker({ runner, signal });

  const Import = createImport({
    docker,
    inspection: createDockerInspection({ docker, signal }),
    trace,
  });

  const request = {
    composeProject: context.composeProject,
    from: input.from,
    model: prepared.data.model,
    map: input.volumeMap,
    move: input.move === true,
  };

  const planned = await attempt(trace, () => Import.execute({ ...request, apply: false }));

  if (!planned.success || input['dry-run']) {
    return planned;
  }

  // --move deletes the old volumes: asked first, as `workspace prune` does. A script without -f
  // gets `volume_move_confirmation_required` and the plan in the report.
  if (input.move && !planned.data.problems.length) {
    const confirmed = await askedToContinue(
      input,
      question,
      `Ace will copy, check, then delete each old volume:\n${moveListing(planned.data.volumes)}`,
    );

    if (!confirmed.success) {
      return confirmed;
    }

    if (!confirmed.data) {
      const { report } = trace;

      report.volumes = planned.data;

      return fail('volume_move_confirmation_required');
    }
  }

  return attempt(trace, () => Import.execute({ ...request, apply: true }));
}
