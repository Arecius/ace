import { operation, Rejection, rejectWith } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { createSetup } from '@/projects/operations/setup.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import { createSeed, type SeededVolume, type SeedStrategy } from '@/volumes/operations/seed.ts';
import { type Compose, createCompose } from '@/stacks/compose.ts';
import { createDerive, type DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import {
  createUp as createStackUp,
  createUpCheck,
  type ServiceReadiness,
  variantChanged,
} from '@/stacks/operations/up.ts';
import { createSharedBuilds } from '@/stacks/shared-builds.ts';
import type { StackVariant } from '@/stacks/variants.ts';
import { createRun } from '@/tasks/operations/run.ts';
import { createEnsure } from '@/workspaces/operations/ensure.ts';

type UpInput = {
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
};

// The workspace a call works on, and whether that call created it.
export type Reached = { context: DerivedContext; created: boolean };

export type Started = {
  created: boolean;
  workspaceName: string;
  projectId: string;
  // Each started service with its container and readiness: ready, unverified (no healthcheck) or
  // exited (a one-shot that finished).
  services: ServiceReadiness[];
  // Volumes copied from another workspace before the stack first started.
  seeded: SeededVolume[];
};

// As `docker compose up` on a running stack: nothing to do is not a refusal.
export type AlreadyRunning = { alreadyRunning: true; workspace: string; services: string[] };

// What the validation found: the workspace, or the project to create it in.
type Selected = { context: DerivedContext; resumed: boolean } | { project: DerivedContext };

// Creation-only options: they pick how a new workspace is made, so an existing one rejects them.
export const branchProblem = '--branch only goes with up -w <name> when it creates that workspace.';

/**
 * Workspaces.Up: brings a workspace up from nothing: creates the named workspace when it does not
 * exist yet, sets the project up, seeds its volumes from the workspaces ace.yaml names, starts the
 * stack and runs the startup tasks in order.
 *
 * @returns What was started, with the volumes seeded and whether the workspace was created; or
 *   `alreadyRunning` with the workspace and its services when there was nothing to do.
 * @error `arguments_invalid`: a branch was given for a workspace that already exists; the field
 *   `arguments` says so.
 * @error `volume_seed_confirmation_required`: that of `Volumes.Seed`; the caller can ask and call
 *   again with `resume`, given what `located` received.
 * @error Those of `Workspaces.Derive`, `Workspaces.Ensure`, `Projects.Setup`, `Volumes.Seed`,
 *   `Stacks.Up` and Compose pass through. That of a startup task's `Tasks.Run` passes through
 *   with the task in the field `startupFailed`.
 */
export function createUp({
  runner,
  signal,
  cancel,
  probe,
  notice = () => {},
  located = () => {},
  trace,
  docker = createDocker({ runner, signal }),
  lastingDocker = createDocker({ runner, signal: new AbortController().signal }),
  compose = createCompose({ runner, signal, trace }),
  inspection = createDockerInspection({ docker, signal }),
}: {
  runner: ProcessRunner;
  // Ends everything the operation runs; `cancel` aborts it from inside a startup task.
  signal: AbortSignal;
  cancel?: () => void;
  probe?: Probe;
  // A line of what Ace is doing, for a person: an image reused or built, a volume seeded.
  notice?: (line: string) => void;
  // Called as soon as the workspace is known, so a refusal after it can still name it and a
  // later call can resume from it. Not called by a call that resumes.
  located?: (reached: Reached) => void;
  trace: Trace;
  // Test seams; built from the runner otherwise.
  docker?: Docker;
  // Removes startup task containers and starts a seed's source again; built on a signal the
  // caller never aborts.
  lastingDocker?: Docker;
  compose?: Compose;
  inspection?: DockerInspection;
}) {
  const { report } = trace;

  const sharedBuilds = createSharedBuilds({
    docker,
    git: createGit({ runner, signal }),
    slotsDir: () => slotPoolDir(),
    notice,
    signal,
  });

  const Derive = createDerive({ inspection, probe, trace });
  const Ensure = createEnsure({ runner, signal, trace });
  const UpCheck = createUpCheck({ compose, inspection, trace });
  const Setup = createSetup({ trace, runner, signal });
  const Seed = createSeed({ docker, restartDocker: lastingDocker, notice, trace });
  const StackUp = createStackUp({ compose, docker, inspection, sharedBuilds, trace });

  const Run = createRun({
    compose,
    inspection,
    cleanupDocker: lastingDocker,
    builds: sharedBuilds,
    cancel,
    trace,
  });

  return operation({
    name: 'Workspaces.Up',
    trace,
    validate,

    async process(input: UpInput, selected): Promise<Started | AlreadyRunning> {
      const { services, build } = input;
      const { context, created, resumed } = await reach(input, selected);

      if (!resumed) {
        const running = await prepare(input, context, created);

        if (running) {
          return running;
        }
      }

      const seeded = await seedVolumes(input, context);
      const started = await unlessRunning(() => StackUp.execute({ context, services, build }));

      if ('alreadyRunning' in started) {
        return started;
      }

      await runStartupTasks(context);

      return {
        created,
        workspaceName: context.workspaceName,
        projectId: context.manifest.project.id,
        services: started.services,
        seeded,
      };
    },
  });

  // The workspace as it is, or the project a named workspace that does not exist is created in.
  async function validate(input: UpInput): Promise<Selected> {
    const { directory, workspace, variant, resume } = input;

    if (resume) {
      return { context: resume.context, resumed: true };
    }

    const named = workspace !== undefined && workspace !== 'default';
    const asked = { directory, workspace, variant, changeVariant: true };
    const context = named ? await derivedIfExists(asked) : await Derive.execute(asked);

    if (!context) {
      return {
        project: await Derive.execute({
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

  // The workspace to bring up: the one found, the one a call resumes, or the one created now.
  async function reach(
    input: UpInput,
    selected: Selected,
  ): Promise<Reached & { resumed: boolean }> {
    if ('context' in selected) {
      const { context, resumed } = selected;

      return { context, created: input.resume?.created === true, resumed };
    }

    const { directory, workspace, variant, branches } = input;

    await Ensure.execute({ context: selected.project, name: workspace as string, branches });

    const reached = {
      context: await Derive.execute({ directory, workspace, variant, changeVariant: true }),
      created: true,
    };

    located(reached);

    return { ...reached, resumed: false };
  }

  // The running stack when there is nothing to do; otherwise sets the project up and gives null.
  async function prepare(
    { services, build }: UpInput,
    context: DerivedContext,
    created: boolean,
  ): Promise<AlreadyRunning | null> {
    // A stack that is already running has nothing to set up or start: say so before touching
    // anything. --build still builds, and Compose then recreates what the new images changed;
    // another variant re-renders the stack, and Compose recreates what it changed.
    if (!created && !build && !variantChanged(context)) {
      const running = await unlessRunning(async () => {
        await UpCheck.execute({ context, services });

        return null;
      });

      if (running) {
        return running;
      }
    }

    // Clone what is missing and copy the env files that do not exist yet, before Compose reads
    // them.
    await Setup.execute({ project: context.project });

    return null;
  }

  async function derivedIfExists(
    asked: Parameters<typeof Derive.execute>[0],
  ): Promise<DerivedContext | null> {
    try {
      return await Derive.execute(asked);
    } catch (error) {
      if (
        error instanceof Rejection &&
        error.errors.some(({ id }) => id === 'workspace_not_found')
      ) {
        return null;
      }

      throw error;
    }
  }

  // Volumes ace.yaml seeds from another workspace, copied before Compose first creates them
  // empty. A workspace named as a source that does not exist leaves its volumes empty.
  async function seedVolumes(
    { directory, seedStrategy, confirmSeedCopy }: UpInput,
    context: DerivedContext,
  ): Promise<SeededVolume[]> {
    const names = new Set(
      Object.values(context.manifest.resources.volumes).flatMap((volume) =>
        volume.seed && volume.seed !== context.workspaceName ? [volume.seed] : [],
      ),
    );

    if (!names.size) {
      return [];
    }

    const { model } = await compose.prepare({ context });
    const sources: Record<string, string> = {};

    for (const name of names) {
      const source = await derivedIfExists({ directory, workspace: name, variant: undefined });

      if (source) {
        sources[name] = source.composeProject;
      }
    }

    return Seed.execute({
      composeProject: context.composeProject,
      workspaceName: context.workspaceName,
      manifest: context.manifest,
      model,
      sources,
      strategy: seedStrategy,
      confirmCopy: confirmSeedCopy,
    });
  }

  // Startup tasks run in order on every up, once the stack is up; the first failure stops the
  // rest and is the error of `up`.
  async function runStartupTasks(context: DerivedContext): Promise<void> {
    const completed: string[] = [];
    report.startupTasks = completed;

    for (const task of context.manifest.startup.tasks) {
      let refusal: Rejection | null = null;

      try {
        await Run.execute({ context, task, forwarded: [] });
      } catch (error) {
        if (!(error instanceof Rejection)) {
          throw error;
        }

        refusal = error;
      }

      // The task's own report fields are about that task, not about this `up`.
      delete report.completed;
      delete report.halted;

      if (refusal) {
        throw new Rejection(refusal.errors, {
          fields: { ...refusal.fields, startupFailed: task },
          details: refusal.details,
        });
      }

      completed.push(task);
    }
  }
}

// What `run` gives, or the running stack when its only refusal is that there is nothing to start.
async function unlessRunning<T>(run: () => Promise<T>): Promise<T | AlreadyRunning> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    const [refusal] = error.errors;

    if (error.errors.length !== 1 || refusal.id !== 'stack_already_running') {
      throw error;
    }

    return {
      alreadyRunning: true,
      workspace: String(refusal.workspace),
      services: String(refusal.services).split(','),
    };
  }
}
