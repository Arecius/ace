import { attempt, fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createEnsure } from '@/workspaces/operations/ensure.ts';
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

  // `default` is the project's own checkout, never a named workspace.
  if (name === 'default') {
    return fail('workspace_default_protected');
  }

  const Select = createSelect({ trace });
  const existing = await attempt(trace, () => Select.execute({ directory: cwd, workspace: name }));

  if (existing.success) {
    return succeed({ name, workspaceRoot: existing.data.workspaceRoot, created: false });
  }

  if (!existing.errors.includes('workspace_not_found')) {
    return existing;
  }

  const project = await attempt(trace, () => Select.execute({ directory: cwd }));

  if (!project.success) {
    return project;
  }

  const ensured = await attempt(trace, () =>
    createEnsure({ runner, signal, trace }).execute({
      context: project.data,
      name,
      branches: input.branches,
    }),
  );

  return ensured.success ? succeed({ name, ...ensured.data, created: true }) : ensured;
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

  if (name !== 'default' && !input.yes && !input.force) {
    const answer = await question(`Remove workspace ${name}? [y/N]: `);

    if (!answer.success) {
      return answer;
    }

    if (!answer.data) {
      return fail('confirmation_required');
    }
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
  const listed = await attempt(trace, () => Prune.execute({ ...request, apply: false }));

  if (!listed.success || !listed.data.stacks.length) {
    return listed;
  }

  // Asked on the terminal, as `docker system prune` does; -f answers yes. A script without -f gets
  // `confirmation_required` and the listing in the report.
  if (!input.force) {
    const answer = await question(
      `Ace will remove:\n${pruneListing(listed.data.stacks)}Are you sure you want to continue? [y/N]: `,
    );

    if (!answer.success) {
      return answer;
    }

    if (!answer.data) {
      const { report } = trace;

      report.prune = listed.data.stacks;

      return fail('confirmation_required');
    }
  }

  return attempt(trace, () => Prune.execute({ ...request, apply: true }));
}
