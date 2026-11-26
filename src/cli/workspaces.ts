import { attempt, type OperationResult, succeed } from '@/core/operation.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import { createList } from '@/workspaces/operations/list.ts';
import { createRemove } from '@/workspaces/operations/remove.ts';
import { createPrune, type PrunedStack } from '@/workspaces/operations/prune.ts';
import { createSelect } from '@/projects/operations/select.ts';
import type { Arguments } from './arguments.ts';
import type { Question } from './question.ts';
import { refuseArguments } from './refusal.ts';

type WorkspaceCommand = {
  input: Arguments;
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

function nameProblem(name: string | undefined, extra: string[]): string {
  return name ? `Unexpected argument ${extra[0]}.` : 'The workspace name is missing.';
}

function creationProblem(
  input: Arguments,
  name: string | undefined,
  extra: string[],
): string | null {
  if (!name || extra.length) {
    return nameProblem(name, extra);
  }

  if (input.workspace) {
    return 'workspace create takes the name as an argument, not -w.';
  }

  const [given] = [
    input.root !== undefined && '--root',
    input.services.length && '--services',
    input.profiles.length && '--profile',
  ].filter(Boolean);

  return given ? `${given} does not go with workspace create.` : null;
}

// `ace workspace create <name> [--branch repo:branch]`: makes the workspace without starting it.
// An existing workspace is left exactly as it is.
export async function createWorkspace({
  input,
  cwd,
  trace,
  runner,
  signal,
}: WorkspaceCommand): Promise<OperationResult<unknown>> {
  const [, , name, ...extra] = input.command;

  const problem = creationProblem(input, name, extra);

  if (problem) {
    return refuseArguments(trace, problem);
  }

  return attempt(trace, () =>
    createCreate({ runner, signal, trace }).execute({
      directory: cwd,
      name,
      branches: input.branches,
    }),
  );
}

export async function listWorkspaces({
  cwd,
  trace,
  runner,
  signal,
}: WorkspaceCommand): Promise<OperationResult<unknown>> {
  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });

  return attempt(trace, () => createList({ inspection, trace }).execute({ directory: cwd }));
}

export async function workspacePath({
  input,
  cwd,
  trace,
}: WorkspaceCommand): Promise<OperationResult<string>> {
  const [, , name, ...extra] = input.command;

  if (!name || extra.length) {
    return refuseArguments(trace, nameProblem(name, extra));
  }

  const selected = await attempt(trace, () =>
    createSelect({ trace }).execute({ directory: cwd, workspace: name }),
  );

  return selected.success ? succeed(selected.data.workspaceRoot) : selected;
}

// --yes (or Docker's -f) acknowledges the removal; otherwise only a terminal can confirm it.
export async function removeWorkspace({
  input,
  cwd,
  trace,
  runner,
  signal,
  question,
}: WorkspaceCommand & { question: Question }): Promise<OperationResult<unknown>> {
  const [, , name, ...extra] = input.command;

  // Removal never infers its target: the name is a required positional, as for create.
  if (!name || extra.length || input.workspace) {
    const problem = input.workspace
      ? 'workspace remove takes the name as an argument, not -w.'
      : nameProblem(name, extra);

    return refuseArguments(trace, problem);
  }

  let confirmed = input.yes === true || input.force === true;

  // `default` is never removed, whatever the answer: there is nothing to ask.
  if (name !== 'default' && !confirmed) {
    // A workspace that does not exist is said before the question, not after the yes.
    const found = await attempt(trace, () =>
      createSelect({ trace }).execute({ directory: cwd, workspace: name }),
    );

    if (!found.success) {
      return found;
    }

    const answer = await question(`Remove workspace ${name}? [y/N]: `);

    if (!answer.success) {
      return answer;
    }

    confirmed = answer.data === true;
  }

  const docker = createDocker({ runner, signal });

  return attempt(trace, () =>
    createRemove({
      docker,
      inspection: createDockerInspection({ docker, signal }),
      runner,
      signal,
      trace,
    }).execute({
      directory: cwd,
      name,
      confirmed,
      // `-v`/`--volumes` is Docker's name for it.
      deleteData: input['delete-data'] === true || input.volumes === true,
      discardSource: input['discard-source'] === true,
    }),
  );
}

// What prune would remove, one line per stack, for the question.
function pruneListing(stacks: PrunedStack[]): string {
  return stacks
    .map(({ composeProject, folder, containers, networks, volumes, images }) => {
      const parts = [
        containers.length ? `${containers.length} container(s)` : '',
        networks.length ? `${networks.length} network(s)` : '',
        volumes.length ? `volumes ${volumes.join(', ')}` : '',
        images.length ? `images ${images.join(', ')}` : '',
      ].filter(Boolean);

      return `  ${composeProject} (${folder ?? 'no folder recorded'}): ${parts.join(', ')}\n`;
    })
    .join('');
}

export async function pruneWorkspaces({
  input,
  cwd,
  trace,
  runner,
  signal,
  question,
}: WorkspaceCommand & { question: Question }): Promise<OperationResult<unknown>> {
  if (input.workspace) {
    return refuseArguments(trace, 'workspace prune covers every workspace: drop -w.');
  }

  const docker = createDocker({ runner, signal });

  const Prune = createPrune({
    docker,
    inspection: createDockerInspection({ docker, signal }),
    trace,
  });

  const request = { directory: cwd, volumes: input.volumes === true, images: input.all === true };

  const listed = await attempt(trace, () =>
    Prune.execute({ ...request, apply: false, confirmed: false }),
  );

  if (!listed.success || !listed.data.stacks.length) {
    return listed;
  }

  let confirmed = input.force === true;

  // Asked on the terminal, as `docker system prune` does; -f answers yes. A script without -f gets
  // `confirmation_required` and the listing in the report.
  if (!confirmed) {
    const answer = await question(
      `Ace will remove:\n${pruneListing(listed.data.stacks)}Are you sure you want to continue? [y/N]: `,
    );

    if (!answer.success) {
      return answer;
    }

    confirmed = answer.data === true;
  }

  return attempt(trace, () =>
    Prune.execute({ ...request, apply: true, confirmed, shown: listed.data.stacks }),
  );
}
