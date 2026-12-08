import { attempt } from '@/cli/attempt.ts';
import { createGit } from '@/infrastructure/git.ts';
import { Init } from '@/projects/operations/init.ts';
import { PlanInit } from '@/projects/operations/planInit.ts';
import type { Call, Outcome } from './call.ts';

// `ace init`: writes ace.yaml in the current folder from its Compose file.
export async function initCommand(call: Call): Promise<Outcome> {
  const { cwd, trace, runner, signal, complete } = call;

  call.performs('Projects.Init');

  return complete(
    await attempt(trace, () =>
      Init.execute({ git: createGit({ runner, signal }), directory: cwd }),
    ),
  );
}

// `ace plan init`: the ace.yaml `ace init` would write and the Compose edits, writing nothing.
export async function planInitCommand(call: Call): Promise<Outcome> {
  const { cwd, trace, runner, signal, complete } = call;

  call.performs('Projects.Init.Plan');

  return complete(
    await attempt(trace, () =>
      PlanInit.execute({ git: createGit({ runner, signal }), directory: cwd }),
    ),
  );
}
