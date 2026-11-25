import { attempt, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createGit } from '@/infrastructure/git.ts';
import { createSetup } from '@/projects/operations/setup.ts';
import { createSharedBuilds } from '@/stacks/shared-builds.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import {
  createUp as createStackUp,
  createUpCheck,
  variantChanged,
  type ServiceReadiness,
} from '@/stacks/operations/up.ts';
import { createEnsure } from '@/workspaces/operations/ensure.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { SeededVolume } from '@/volumes/operations/seed.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import type { Arguments } from './arguments.ts';
import { deriveContext } from './stacks.ts';
import { refuseArguments } from './refusal.ts';
import type { Question } from './question.ts';
import { seedVolumes } from './volumes.ts';

type UpResult = {
  created: boolean;
  workspaceName: string;
  projectId: string;
  // Each started service with its container and readiness: ready, unverified (no healthcheck) or
  // exited (a one-shot that finished).
  services: ServiceReadiness[];
  // Volumes copied from another workspace before the stack first started.
  seeded: SeededVolume[];
};

type UpDependencies = {
  input: Arguments;
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  // Called as soon as the context is known so the envelope can name the project and workspace.
  onContext: (context: DerivedContext) => void;
  // A line of what Ace is doing, for a person: an image reused or built.
  notice?: (line: string) => void;
  // Asks before a seed that stops another workspace's service; nobody to ask when omitted.
  question?: Question;
};

// Creation-only options: they pick how a new workspace is made, so an existing one rejects them.
const branchProblem = '--branch only goes with up -w <name> when it creates that workspace.';

function hasCreationOnlyOptions(input: Arguments): boolean {
  return Object.keys(input.branches).length > 0;
}

// `ace up [-w <name>] [service ...]`: derives the workspace from the directory (creating a
// named one when it does not exist yet), then starts the default services or the named ones.
export async function runUp({
  input,
  cwd,
  trace,
  runner,
  signal: callerSignal,
  probe,
  onContext,
  notice = () => {},
  question = () => Promise.resolve(succeed(null)),
}: UpDependencies): Promise<OperationResult<UpResult>> {
  const cancellation = new AbortController();
  const signal = AbortSignal.any([callerSignal, cancellation.signal]);
  const named = input.workspace !== undefined && input.workspace !== 'default';

  // A named workspace lives under the workspaces root, found from the project, not from --root;
  // profiles come from ace.yaml only.
  if (input.root !== undefined || input.profiles.length) {
    const flag = input.root !== undefined ? '--root' : '--profile';

    return refuseArguments(trace, `${flag} does not go with up.`);
  }

  if (!named && hasCreationOnlyOptions(input)) {
    return refuseArguments(trace, branchProblem);
  }

  const dependencies = { cwd, trace, runner, signal, probe, changeVariant: true };
  let derived = await deriveContext({ input, ...dependencies });
  let created = false;

  if (!derived.success && named && derived.errors.includes('workspace_not_found')) {
    const project = await deriveContext({
      input: { ...input, workspace: undefined },
      ...dependencies,
    });

    if (!project.success) {
      return project;
    }

    const ensured = await attempt(trace, () =>
      createEnsure({ runner, signal, trace }).execute({
        context: project.data,
        name: input.workspace as string,
        branches: input.branches,
      }),
    );

    if (!ensured.success) {
      return ensured;
    }

    created = true;
    derived = await deriveContext({ input, ...dependencies });
  }

  if (!derived.success) {
    return derived;
  }

  const context = derived.data;
  onContext(context);

  if (!created && hasCreationOnlyOptions(input)) {
    return refuseArguments(trace, branchProblem);
  }

  const docker = createDocker({ runner, signal });
  const compose = createCompose({ runner, signal, trace });
  const inspection = createDockerInspection({ docker, signal });

  // A stack that is already running has nothing to set up or start: say so before touching anything.
  // --build still builds, and Compose then recreates what the new images changed; another variant
  // re-renders the stack, and Compose recreates what it changed.
  if (!created && !input.build && !variantChanged(context)) {
    const running = await attempt(trace, () =>
      createUpCheck({ compose, inspection, trace }).execute({
        context,
        services: input.services,
      }),
    );

    if (!running.success) {
      return running;
    }
  }

  // Clone what is missing and copy the env files that do not exist yet, before Compose reads them.
  const setup = await attempt(trace, () =>
    createSetup({ trace, runner, signal }).execute({
      project: context.project,
    }),
  );

  if (!setup.success) {
    return setup;
  }

  // Volumes ace.yaml seeds from another workspace, copied before Compose first creates them empty.
  const seeded = await seedVolumes({
    input,
    context,
    trace,
    runner,
    signal,
    question,
    notice,
    modelOf: async () => {
      const prepared = await attempt(trace, () => compose.prepare({ context }));

      return prepared.success ? succeed(prepared.data.model) : prepared;
    },
    composeProjectOf: async (workspace) => {
      const source = await deriveContext({
        input: { ...input, workspace, variant: undefined, sets: {} },
        ...dependencies,
        changeVariant: false,
      });

      if (!source.success) {
        return source.errors.includes('workspace_not_found') ? succeed(null) : source;
      }

      return succeed(source.data.composeProject);
    },
  });

  if (!seeded.success) {
    return seeded;
  }

  const started = await attempt(trace, () =>
    createStackUp({
      cancel: () => cancellation.abort(),
      compose,
      docker,
      inspection,
      // Startup task cleanup must still run after the caller's signal aborts the task.
      cleanupDocker: createDocker({ runner, signal: new AbortController().signal }),
      sharedBuilds: createSharedBuilds({
        docker,
        git: createGit({ runner, signal }),
        slotsDir: () => slotPoolDir(),
        notice,
        signal,
      }),
      trace,
    }).execute({ context, services: input.services, build: input.build ?? false }),
  );

  if (!started.success) {
    return started;
  }

  return succeed({
    created,
    workspaceName: context.workspaceName,
    projectId: context.manifest.project.id,
    services: started.data.services,
    seeded: seeded.data,
  });
}
