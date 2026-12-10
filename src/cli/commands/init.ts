import { dirname } from '@std/path';
import { type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createDocker } from '@/docker/docker.ts';
import { createGit } from '@/git/git.ts';
import type { SeedChoice } from '@/projects/projects.ts';
import { ListSeedableVolumes } from '@/projects/operations/listSeedableVolumes.ts';
import { Init } from '@/projects/operations/init.ts';
import {
  type InitPlan,
  type InitVolume,
  PlanInit,
  type PlanInitInput,
} from '@/projects/operations/planInit.ts';
import { FetchSeedVolumeSizes } from '@/projects/operations/fetchSeedVolumeSizes.ts';
import { ListInitNotes } from '@/workspaces/operations/listInitNotes.ts';
import type { Call, Outcome } from './call.ts';

function requestOf({ input, cwd, runner, signal }: Call): PlanInitInput {
  return {
    git: createGit({ runner, signal }),
    directory: cwd,
    seed: input.seed,
    composeProjectName: Deno.env.get('COMPOSE_PROJECT_NAME'),
  };
}

// The plan with what it means for the workspaces joined to its notes, after the project's own.
async function withWorkspaceNotes(plan: InitPlan): Promise<InitPlan> {
  const notes = await ListInitNotes.execute({
    manifest: plan.manifest,
    projectRoot: dirname(plan.manifestPath),
  });

  return { ...plan, notes: [...plan.notes, ...notes] };
}

// The names of the volumes the person wants new workspaces to get a copy of.
async function askSeeds(call: Call, volumes: InitVolume[]): Promise<OperationResult<SeedChoice>> {
  const { runner, signal, question, ask } = call;
  const seedable = await ListSeedableVolumes.execute({ volumes });

  if (!seedable.length) {
    return succeed([]);
  }

  ask('Reading the volume sizes from Docker (up to 30 s)...\n');

  const sized = await FetchSeedVolumeSizes.execute({
    docker: createDocker({ runner, signal }),
    volumes: seedable,
  });

  const chosen: string[] = [];

  for (const { name, size } of sized) {
    const answer = await question(
      `Give each new workspace a copy of volume ${name} (${size ?? 'size unknown'})?\n` +
        "It is copied at the first ace up -w, with the source's service stopped meanwhile; a full copy asks first. [y/N] ",
    );

    if (!answer.success) {
      return answer;
    }

    if (answer.data) {
      chosen.push(name);
    }
  }

  return succeed(chosen);
}

// `ace init`: writes ace.yaml in the current folder from its Compose file. On a terminal, and
// without --seed, it first asks which volumes new workspaces get a copy of.
export async function initCommand(call: Call): Promise<Outcome> {
  const { input, trace, complete, inputIsTerminal, outputIsTerminal } = call;

  call.performs('Projects.Init');

  const request = requestOf(call);
  const asks = !input.seed && !input.json && inputIsTerminal() && outputIsTerminal();

  if (asks) {
    const planned = await attempt(trace, () => PlanInit.execute(request));

    if (!planned.success) {
      return complete(planned);
    }

    const answered = await askSeeds(call, planned.data.volumes);

    if (!answered.success) {
      return complete(answered);
    }

    request.seed = answered.data;
  }

  // The notes are read before the write: a read that is refused leaves no ace.yaml behind.
  return complete(
    await attempt(trace, async () => {
      const plan = await withWorkspaceNotes(await PlanInit.execute(request));

      return Init.execute({ plan });
    }),
  );
}

// `ace plan init`: the ace.yaml `ace init` would write and the Compose edits, writing nothing. It
// never asks.
export async function planInitCommand(call: Call): Promise<Outcome> {
  const { trace, complete } = call;

  call.performs('Projects.Init.Plan');

  return complete(
    await attempt(trace, async () => withWorkspaceNotes(await PlanInit.execute(requestOf(call)))),
  );
}
