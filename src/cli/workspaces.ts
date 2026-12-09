import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import { Create } from '@/workspaces/operations/create.ts';
import { List } from '@/workspaces/operations/list.ts';
import { Remove } from '@/workspaces/operations/remove.ts';
import { RepairLinks } from '@/workspaces/operations/repairLinks.ts';
import { worktreeLinks } from '@/projects/worktreeWorkspaces.ts';
import { brokenDefinitionLinks } from '@/projects/definitionLinks.ts';
import { Prune, type PruneOutput, type PrunedStack } from '@/workspaces/operations/prune.ts';
import { Select } from '@/projects/operations/select.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { unknownSnapshotLine } from './human/snapshots.ts';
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

// Before a command that works on a named workspace: mends the links a move or a rename of the
// main checkout broke, Git's and those to the definition files. A workspace that cannot be
// selected is left for the command itself to refuse.
export async function repairWorkspaceLinks(
  command: Omit<WorkspaceCommand, 'input'> & { workspace: string; notice: NoticeSink },
): Promise<OperationResult<unknown>> {
  const { cwd, trace, runner, signal, workspace, notice } = command;
  const selected = await attempt(trace, () => Select.execute({ directory: cwd, workspace }));

  if (!selected.success) {
    return succeed(null);
  }

  const links = await worktreeLinks(selected.data);
  const definitions = await brokenDefinitionLinks(selected.data);

  if (!definitions.length && !links.some(({ broken }) => broken)) {
    return succeed(null);
  }

  return attempt(trace, () =>
    RepairLinks.execute({ git: createGit({ runner, signal }), context: selected.data, notice }),
  );
}

// `ace workspace create <name> [--branch repo:branch]`: makes the workspace without starting it.
// An existing workspace is left exactly as it is.
export async function createWorkspace(
  command: WorkspaceCommand & { notice: NoticeSink },
): Promise<OperationResult<unknown>> {
  const { input, cwd, trace, runner, signal, notice } = command;
  const [, , name, ...extra] = input.command;

  const problem = creationProblem(input, name, extra);

  if (problem) {
    return refuseArguments(trace, problem);
  }

  return attempt(trace, () =>
    Create.execute({
      git: createGit({ runner, signal }),
      directory: cwd,
      name,
      branches: input.branches,
      notice,
    }),
  );
}

export async function listWorkspaces(command: WorkspaceCommand): Promise<OperationResult<unknown>> {
  const { cwd, trace, runner, signal } = command;
  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });

  return attempt(trace, () => List.execute({ inspection, directory: cwd }));
}

export async function workspacePath(command: WorkspaceCommand): Promise<OperationResult<string>> {
  const { input, cwd, trace } = command;
  const [, , name, ...extra] = input.command;

  if (!name || extra.length) {
    return refuseArguments(trace, nameProblem(name, extra));
  }

  const selected = await attempt(trace, () => Select.execute({ directory: cwd, workspace: name }));

  return selected.success ? succeed(selected.data.workspaceRoot) : selected;
}

// --yes (or Docker's -f) acknowledges the removal; otherwise only a terminal can confirm it.
export async function removeWorkspace(
  command: WorkspaceCommand & { question: Question },
): Promise<OperationResult<unknown>> {
  const { input, cwd, trace, runner, signal, question } = command;
  const [, , name, ...extra] = input.command;

  // Removal never infers its target: the name is a required positional, as for create.
  if (!name || extra.length || input.workspace) {
    const problem = input.workspace
      ? 'workspace remove takes the name as an argument, not -w.'
      : nameProblem(name, extra);

    return refuseArguments(trace, problem);
  }

  const docker = createDocker({ runner, signal });

  const remove = (confirmed: boolean) =>
    attempt(trace, () =>
      Remove.execute({
        docker,
        inspection: createDockerInspection({ docker, signal }),
        runner,
        git: createGit({ runner, signal }),
        directory: cwd,
        name,
        confirmed,
        // `-v`/`--volumes` is Docker's name for it.
        deleteData: input['delete-data'] === true || input.volumes === true,
        discardSource: input['discard-source'] === true,
      }),
    );

  const refused = await remove(input.yes === true || input.force === true);

  if (refused.success || refused.errors[0].id !== 'confirmation_required') {
    return refused;
  }

  // A workspace that does not exist is said before the question, not after the yes.
  const found = await attempt(trace, () => Select.execute({ directory: cwd, workspace: name }));

  if (!found.success) {
    return found;
  }

  const answer = await question(`Remove workspace ${name}? [y/N]: `);

  if (!answer.success) {
    return answer;
  }

  // With no terminal, or with --json, the refusal stands. A terminal that said no is not "no
  // terminal": nothing is removed, and the answer says so.
  if (answer.data === null) {
    return refused;
  }

  return answer.data ? remove(true) : fail('confirmation_declined');
}

function pruneParts({ containers, networks, volumes, images }: PrunedStack): string {
  return [
    containers.length ? `${containers.length} container(s)` : '',
    networks.length ? `${networks.length} network(s)` : '',
    volumes.length ? `volumes ${volumes.join(', ')}` : '',
    images.length ? `images ${images.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

// What prune would remove, for the question: the leftovers, then, apart, the stacks Ace cannot
// tell whose they are, each with what was measured, and the stacks left out for holding only
// volumes.
function pruneListing(listed: PruneOutput): string {
  const { stacks, onlyVolumes = [], snapshots = [], unknownSnapshots = [] } = listed;
  const leftovers = stacks.filter(({ owner }) => owner === 'leftover');
  const unknown = stacks.filter(({ owner }) => owner === 'unknown');
  let text = '';

  if (leftovers.length) {
    text += 'Ace will remove:\n';

    for (const stack of leftovers) {
      text += `  ${stack.composeProject} (${stack.folder ?? 'no folder recorded'}): ${pruneParts(stack)}\n`;
    }
  }

  if (unknown.length) {
    text += `${leftovers.length ? 'And' : 'Ace will remove'}, from stacks with no container:\n`;

    for (const stack of unknown) {
      const made = stack.measured
        ? `created ${stack.measured.slice(0, 10)}, newest of its volumes and networks`
        : 'Docker gave no creation date';

      text += `  ${stack.composeProject} (${made}): ${pruneParts(stack)}\n`;

      if (stack.keptVolumes?.length) {
        text += `    volumes ${stack.keptVolumes.join(', ')} stay; --volumes removes them\n`;
      }
    }

    text +=
      'Ace cannot tell which checkout made these (for example another clone of this project), and what they hold goes with them.\n';
  }

  for (const { composeProject, volumes } of onlyVolumes) {
    text += `Only volumes, left alone: ${composeProject} (${volumes.join(', ')}); use --volumes.\n`;
  }

  if (snapshots.length) {
    text += `Ace will remove these seed snapshots, which no workspace will use: ${snapshots.join(', ')}\n`;
  }

  for (const left of unknownSnapshots) {
    text += `${unknownSnapshotLine(left)}\n`;
  }

  return text;
}

export async function pruneWorkspaces(
  command: WorkspaceCommand & { question: Question },
): Promise<OperationResult<unknown>> {
  const { input, cwd, trace, runner, signal, question } = command;

  if (input.workspace) {
    return refuseArguments(trace, 'workspace prune covers every workspace: drop -w.');
  }

  const docker = createDocker({ runner, signal });

  const request = {
    docker,
    inspection: createDockerInspection({ docker, signal }),
    directory: cwd,
    volumes: input.volumes === true,
    images: input.all === true,
  };

  // -f is the yes, so the one scan is the one that removes.
  if (input.force === true) {
    return attempt(trace, () => Prune.execute({ ...request, apply: true, confirmed: true }));
  }

  const listed = await attempt(trace, () =>
    Prune.execute({ ...request, apply: false, confirmed: false }),
  );

  if (!listed.success || !(listed.data.stacks.length || listed.data.snapshots?.length)) {
    return listed;
  }

  // Asked on the terminal, as `docker system prune` does. A script without -f gets
  // `confirmation_required` and the listing in the report.
  const answer = await question(
    `${pruneListing(listed.data)}Are you sure you want to continue? [y/N]: `,
  );

  if (!answer.success) {
    return answer;
  }

  if (answer.data === false) {
    return fail('confirmation_declined');
  }

  // What was shown is what goes: the listing is applied as it is, with no second scan of Docker.
  return attempt(trace, () =>
    Prune.execute({
      ...request,
      apply: true,
      confirmed: answer.data === true,
      listed: listed.data,
    }),
  );
}
