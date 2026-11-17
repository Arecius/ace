import { fail, type OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createImport } from '@/volumes/operations/import.ts';
import type { VolumePlan } from '@/volumes/operations/plan.ts';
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

// --move deletes the old volumes: asked on the terminal, as `workspace prune` does; -f answers yes.
// A script without -f gets `confirmation_required` and the plan in the report.
function moveConfirmed(input: Arguments, volumes: VolumePlan[]): boolean {
  if (input.force) {
    return true;
  }

  try {
    if (input.json || !Deno.stdin.isTerminal()) {
      return false;
    }

    const encoder = new TextEncoder();

    Deno.stderr.writeSync(
      encoder.encode(`Ace will copy, check, then delete each old volume:\n${moveListing(volumes)}`),
    );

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
