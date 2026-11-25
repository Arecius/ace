import { attempt, fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createImport } from '@/volumes/operations/import.ts';
import type { VolumePlan } from '@/volumes/operations/plan.ts';
import { createSeed, type SeededVolume } from '@/volumes/operations/seed.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';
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
async function askedToContinue(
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

type SeedCommand = VolumeCommand & {
  // The workspace's Compose model, rendered only when ace.yaml seeds a volume.
  modelOf: () => Promise<OperationResult<ComposeModel>>;
  // The Compose project of another workspace of the project, or null when it does not exist.
  composeProjectOf: (workspace: string) => Promise<OperationResult<string | null>>;
  notice: (line: string) => void;
};

// Before `ace up` starts a workspace, gives it a copy of each volume ace.yaml seeds from another
// workspace and it does not have yet. A full copy that stops the source's running service asks
// first.
export async function seedVolumes({
  input,
  context,
  modelOf,
  trace,
  runner,
  signal,
  question,
  composeProjectOf,
  notice,
}: SeedCommand): Promise<OperationResult<SeededVolume[]>> {
  const names = new Set(
    Object.values(context.manifest.resources.volumes).flatMap((volume) =>
      volume.seed && volume.seed !== context.workspaceName ? [volume.seed] : [],
    ),
  );

  if (!names.size) {
    return succeed([]);
  }

  const model = await modelOf();

  if (!model.success) {
    return model;
  }

  const sources: Record<string, string> = {};

  for (const name of names) {
    const project = await composeProjectOf(name);

    if (!project.success) {
      return project;
    }

    if (project.data) {
      sources[name] = project.data;
    }
  }

  const docker = createDocker({ runner, signal });

  const Seed = createSeed({
    docker,
    restartDocker: createDocker({ runner, signal: new AbortController().signal }),
    notice,
    trace,
  });

  const request = {
    composeProject: context.composeProject,
    workspaceName: context.workspaceName,
    manifest: context.manifest,
    model: model.data,
    sources,
    strategy: input.seedStrategy,
    confirmCopy: input.force === true,
  };

  const seeded = await attempt(trace, () => Seed.execute(request));

  if (seeded.success || seeded.errors[0] !== 'volume_seed_confirmation_required') {
    return seeded;
  }

  const confirmed = await askedToContinue(
    input,
    question,
    'Seeding needs a full copy, and Ace stops the service of the workspace it copies from ' +
      'until the copy is done (minutes for a large volume).\n',
  );

  if (!confirmed.success) {
    return confirmed;
  }

  if (!confirmed.data) {
    return seeded;
  }

  return attempt(trace, () => Seed.execute({ ...request, confirmCopy: true }));
}
