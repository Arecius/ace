import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import { createImport } from '@/volumes/operations/import.ts';
import type { VolumePlan } from '@/volumes/operations/plan.ts';
import { createSeed, type SeededVolume } from '@/volumes/operations/seed.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';
import type { Arguments } from './arguments.ts';
import { refuseArguments } from './refusal.ts';

type VolumeCommand = {
  input: Arguments;
  context: DerivedContext;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

function moveListing(volumes: VolumePlan[]): string {
  return volumes
    .filter((volume) => volume.source)
    .map((volume) => `  ${volume.source} -> ${volume.target}\n`)
    .join('');
}

// A yes/no on the terminal before Ace does something it cannot undo or that takes long; -f answers
// yes, and a script without -f (or with --json) gets no.
function askedToContinue(input: Arguments, message: string): boolean {
  if (input.force) {
    return true;
  }

  try {
    if (input.json || !Deno.stdin.isTerminal()) {
      return false;
    }

    const encoder = new TextEncoder();

    Deno.stderr.writeSync(encoder.encode(message));
    Deno.stderr.writeSync(encoder.encode('Are you sure you want to continue? [y/N]: '));

    const buffer = new Uint8Array(32);
    const read = Deno.stdin.readSync(buffer);

    const answer = new TextDecoder()
      .decode(buffer.subarray(0, read ?? 0))
      .trim()
      .toLowerCase();

    return answer === 'y' || answer === 'yes';
  } catch {
    return false;
  }
}

// --move deletes the old volumes: asked on the terminal, as `workspace prune` does; -f answers yes.
// A script without -f gets `confirmation_required` and the plan in the report.
function moveConfirmed(input: Arguments, volumes: VolumePlan[]): boolean {
  return askedToContinue(
    input,
    `Ace will copy, check, then delete each old volume:\n${moveListing(volumes)}`,
  );
}

// `ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f]`.
export async function importVolumes({
  input,
  context,
  trace,
  runner,
  signal,
}: VolumeCommand): Promise<OperationResult<unknown>> {
  if (!input.from) {
    return refuseArguments(trace, 'volume import needs --from <compose project of the old stack>.');
  }

  const compose = createCompose({ runner, signal, trace });
  const prepared = await compose.prepare({ context });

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

  const planned = await Import.execute({ ...request, apply: false });

  if (!planned.success || input['dry-run']) {
    return planned;
  }

  if (input.move && !planned.data.problems.length && !moveConfirmed(input, planned.data.volumes)) {
    const { report } = trace;

    report.volumes = planned.data;

    return fail('volume_move_confirmation_required');
  }

  return Import.execute({ ...request, apply: true });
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

  const seeded = await Seed.execute(request);

  if (
    seeded.success ||
    seeded.errors[0] !== 'volume_seed_confirmation_required' ||
    !askedToContinue(
      input,
      'Seeding needs a full copy, and Ace stops the service of the workspace it copies from ' +
        'until the copy is done (minutes for a large volume).\n',
    )
  ) {
    return seeded;
  }

  return Seed.execute({ ...request, confirmCopy: true });
}
