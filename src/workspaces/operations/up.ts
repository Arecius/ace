import type { NoticeSink } from '@/core/notice.ts';
import { operation, rejectWith } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { type SetupInventory } from '@/projects/operations/setup.ts';
import { type SeededVolume, type SeedStrategy } from '@/volumes/operations/seed.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { ResolvedEndpointInfo } from '@/stacks/lib/endpointUrls.ts';
import { Derive, type DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import { proxyRoutesOfContext } from '@/stacks/lib/proxyConfig.ts';
import { ProxySync } from '@/stacks/operations/proxySync.ts';
import { Up as StackUp, type ServiceReadiness } from '@/stacks/operations/up.ts';
import type { BuildResult } from '@/stacks/operations/build.ts';
import type { StackVariant } from '@/stacks/lib/variants.ts';
import { type DefinitionChanged, definitionChange } from '@/workspaces/queries/definitionChange.ts';
import { derivedIfExists } from '@/workspaces/queries/derivedIfExists.ts';
import { ignored } from '@/workspaces/lib/ignored.ts';
import { sharedBuilds } from '@/workspaces/lib/sharedBuilds.ts';
import { isRunning, unlessRunning, withNotes } from '@/workspaces/lib/upProgress.ts';
import { RunStartupTasks } from '@/workspaces/operations/runStartupTasks.ts';
import { PrepareUp } from '@/workspaces/operations/prepareUp.ts';
import { Ensure, type WorkspaceStart } from '@/workspaces/operations/ensure.ts';
import { RestoreCopies } from '@/workspaces/operations/restoreCopies.ts';
import { unfinished } from '@/workspaces/queries/unfinished.ts';
import { SeedWorkspaceVolumes } from '@/workspaces/operations/seedVolumes.ts';

export type UpInput = {
  runner: ProcessRunner;
  // Ends everything the operation runs; `cancel` aborts it from inside a startup task.
  signal: AbortSignal;
  git: Git;
  docker: Docker;
  // Removes startup task containers and starts a seed's source again; built on a signal the
  // caller never aborts.
  lastingDocker: Docker;
  compose: Compose;
  inspection: DockerInspection;
  cancel?: () => void;
  probe?: Probe;
  // A line of what Ace is doing, for a person: an image reused or built, a volume seeded.
  notice?: NoticeSink;
  // Called as soon as the workspace is known, so a refusal after it can still name it and a
  // later call can resume from it. Not called by a call that resumes.
  located?: (reached: Reached) => void;
  // Where the command was run; the project is found from it.
  directory: string;
  // The workspace to bring up; a named one that does not exist yet is created.
  workspace?: string;
  // The variant asked for; without one the stack keeps the variant it runs with.
  variant?: StackVariant;
  // Branch per repository key, for a workspace this call creates.
  branches: Record<string, string>;
  services: string[];
  // Build images even when an identical build exists, and on a running stack too.
  build: boolean;
  seedStrategy?: SeedStrategy;
  // The user said yes to a full copy that stops the service of the workspace it copies from.
  confirmSeedCopy: boolean;
  // What an earlier call of the same command reached before the seed needed a yes: this call
  // goes on from the seed, without finding, creating, checking or setting up the workspace again.
  resume?: Reached;
  // The volumes the earlier call seeded before it was refused; they lead `seeded` in the answer.
  seededBefore?: SeededVolume[];
};

// The workspace a call works on, and whether that call created it.
export type Reached = { context: DerivedContext; created: boolean; start?: WorkspaceStart };

export type Started = {
  created: boolean;
  workspaceName: string;
  projectId: string;
  // Each started service with its container and readiness: ready, unverified (no healthcheck) or
  // exited (a one-shot that finished).
  services: ServiceReadiness[];
  // Volumes copied from another workspace before the stack first started.
  seeded: SeededVolume[];
  // Resolved endpoints when at least one endpoint declares a domain.
  endpoints?: ResolvedEndpointInfo[];
} & Partial<WorkspaceStart>;

// As `docker compose up` on a running stack: nothing to do is not a refusal.
export type AlreadyRunning = {
  alreadyRunning: true;
  workspace: string;
  services: string[];
  // The services whose containers were made from another definition, and what applies it.
  definitionChanged?: DefinitionChanged;
};

// What an `up` did on the way, in the order it happened. It comes beside what the `up` returns,
// and as the first fields of its refusal.
export type UpNotes = {
  // The exit code of a Compose that could not render the stack before the project was set up.
  childExitCode?: number | null;
  setup?: SetupInventory;
  // The outcome of each image that went through the shared builds.
  builds?: BuildResult[];
  readinessUnverified?: boolean;
  // The startup tasks that finished.
  startupTasks?: string[];
};

// What the validation found: the workspace, or the project to create it in.
type Selected = { context: DerivedContext; resumed: boolean } | { project: DerivedContext };

// Creation-only options: they pick how a new workspace is made, so an existing one rejects them.
export const branchProblem = '--branch only goes with up -w <name> when it creates that workspace.';

/**
 * Workspaces.Up: brings a workspace up from nothing: creates the named workspace when it does not
 * exist yet, sets the project up, seeds its volumes from the workspaces ace.yaml names, starts the
 * stack and runs the startup tasks in order.
 *
 * @returns What was started, with the volumes seeded, whether the workspace was created and what
 *   a worktree it made of the project's own checkout starts from (`WorkspaceStart`); or
 *   `alreadyRunning` with the workspace and its services when there was nothing to do, and
 *   `definitionChanged` when containers were made from another definition. Either
 *   one with the notes of what was done on the way (`UpNotes`); with startup tasks the notes are
 *   in the report instead, with those of each task.
 * @error `arguments_invalid`: a branch was given for a workspace that already exists; the field
 *   `arguments` says so.
 * @error `volume_seed_confirmation_required`: that of `Volumes.Seed`; the caller can ask and call
 *   again with `resume`, given what `located` received.
 * @error Those of `Stacks.Derive`, `Workspaces.Ensure`, `Projects.Setup`, `Volumes.Seed`,
 *   `Stacks.Up` and Compose pass through. That of a startup task's `Tasks.Run` passes through
 *   with the task in the field `startupFailed`. A refusal before the startup tasks carries the
 *   notes of what was done before it as its first fields.
 */
export const Up = operation({
  name: 'Workspaces.Up',
  validate,
  process,
});

// The workspace as it is, or the project a named workspace that does not exist is created in.
async function validate(input: UpInput): Promise<Selected> {
  const { inspection, probe, located = ignored } = input;
  const { directory, workspace, variant, resume } = input;

  if (resume) {
    return { context: resume.context, resumed: true };
  }

  const named = workspace !== undefined && workspace !== 'default';
  const asked = { directory, workspace, variant, changeVariant: true };

  const context = named
    ? await derivedIfExists(input, asked)
    : await Derive.execute({ inspection, probe, ...asked });

  // A workspace whose creation stopped half way is created again, which finishes it.
  if (!context || (named && (await unfinished(context.workspaceRoot)))) {
    return {
      project: await Derive.execute({
        inspection,
        probe,
        directory,
        workspace: undefined,
        variant,
        changeVariant: true,
      }),
    };
  }

  located({ context, created: false });

  if (Object.keys(input.branches).length > 0) {
    return rejectWith('arguments_invalid', {
      arguments: { problem: branchProblem, usage: null },
    });
  }

  return { context, resumed: false };
}

async function process(
  input: UpInput,
  selected: Selected,
): Promise<(Started | AlreadyRunning) & UpNotes> {
  const { compose, docker, inspection, notice = ignored, signal } = input;
  const { services, build } = input;
  const reached = await reach(input, selected);
  const { created, resumed, start } = reached;
  const { context, restored } = await repaired(input, reached);

  const prepared = resumed ? {} : await PrepareUp.execute({ ...input, context, created, restored });

  if (isRunning(prepared)) {
    return alreadyUp(input, context, prepared);
  }

  const seededNow = await withNotes(prepared, SeedWorkspaceVolumes.execute({ ...input, context }));
  const seeded = [...(input.seededBefore ?? []), ...seededNow];

  const started = await withNotes(
    prepared,
    unlessRunning(
      StackUp.execute({
        compose,
        docker,
        inspection,
        sharedBuilds: sharedBuilds({ docker, notice, signal }),
        context,
        services,
        build,
      }),
    ),
  );

  if ('alreadyRunning' in started) {
    return alreadyUp(input, context, { ...prepared, ...started });
  }

  const notes: UpNotes = {
    ...prepared,
    ...(started.buildResults ? { builds: started.buildResults } : {}),
    readinessUnverified: started.readinessUnverified,
    startupTasks: [],
  };

  const endpoints = context.endpoints?.some((endpoint) => endpoint.hasDomain)
    ? context.endpoints
    : undefined;

  const up: Started = {
    created,
    ...start,
    workspaceName: context.workspaceName,
    projectId: context.manifest.project.id,
    services: started.services,
    seeded,
    ...(endpoints ? { endpoints } : {}),
  };

  if (!context.manifest.startup.tasks.length) {
    return { ...up, ...notes };
  }

  // The notes go to the report before the first task, to stay ahead of the keys each task's
  // notes add there, and so do not travel with the result. They stay there because a task
  // that fails with a defect puts its notes in the report itself, after these.
  Object.assign(currentTrace().report, notes);

  await RunStartupTasks.execute({ ...input, context, completed: notes.startupTasks as string[] });

  return up;
}

// The answer of an `up` with nothing to start, which says when the definition changed since.
async function alreadyUp(
  input: UpInput,
  context: DerivedContext,
  answer: AlreadyRunning & UpNotes,
): Promise<AlreadyRunning & UpNotes> {
  await healProxy(input, context);

  return { ...answer, ...(await definitionChange({ ...input, context })) };
}

// A stack that is already up still has its routes in the proxy: a proxy that was stopped or
// restarted since is brought back by the `up` that has nothing else to do.
async function healProxy(input: UpInput, context: DerivedContext): Promise<void> {
  const { docker, inspection } = input;

  if (proxyRoutesOfContext(context).length > 0) {
    const { composeProject, workspaceName: workspace } = context;

    await ProxySync.execute({ docker, inspection, composeProject, workspace });
  }
}

// Gives a named workspace that was there what it lacks, before anything runs Compose, which
// refuses a missing file it reads. It is then derived anew: the first time noted the file as missing.
async function repaired(
  input: UpInput,
  { context, created, resumed }: Reached & { resumed: boolean },
): Promise<{ context: DerivedContext; restored: string[] }> {
  if (created || resumed || context.workspaceName === 'default') {
    return { context, restored: [] };
  }

  const { git, notice } = input;
  const { restored, defined } = await RestoreCopies.execute({ git, context, notice });

  if (!restored.length && !defined.length) {
    return { context, restored };
  }

  const { inspection, probe, located = ignored } = input;
  const { directory, workspace, variant } = input;

  const anew = await Derive.execute({
    inspection,
    probe,
    directory,
    workspace,
    variant,
    changeVariant: true,
  });

  located({ context: anew, created: false });

  return { context: anew, restored };
}

// The workspace to bring up: the one found, the one a call resumes, or the one created now.
async function reach(input: UpInput, selected: Selected): Promise<Reached & { resumed: boolean }> {
  if ('context' in selected) {
    const { context, resumed } = selected;
    const { created = false, start } = input.resume ?? {};

    return { context, created, start, resumed };
  }

  const { git, inspection, probe, located = ignored } = input;
  const { directory, workspace, variant, branches, notice } = input;
  const name = workspace as string;

  const { start } = await Ensure.execute({
    git,
    context: selected.project,
    name,
    branches,
    notice,
  });

  const reached = {
    context: await Derive.execute({
      inspection,
      probe,
      directory,
      workspace,
      variant,
      changeVariant: true,
    }),
    created: true,
    start,
  };

  located(reached);

  return { ...reached, resumed: false };
}
