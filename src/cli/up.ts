import type { NoticeSink } from '@/core/notice.ts';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { createCompose } from '@/stacks/compose.ts';
import type { Trace } from '@/core/trace.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import type { SeededVolume } from '@/volumes/operations/seed.ts';
import {
  type AlreadyRunning,
  branchProblem,
  type Reached,
  type Started,
  type UpNotes,
  Up,
} from '@/workspaces/operations/up.ts';
import type { Arguments } from './arguments.ts';
import { requestedVariant } from './stacks.ts';
import { refuseArguments } from './refusal.ts';
import type { Question } from './question.ts';
import { askedToContinue } from './volumes.ts';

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
  notice?: NoticeSink;
  // Asks before a seed that stops another workspace's service; nobody to ask when omitted.
  question?: Question;
};

// `ace up [-w <name>] [service ...]`: brings up the workspace of the directory or the named one
// (created when it does not exist yet), with the default services or the named ones.
export async function runUp(
  dependencies: UpDependencies,
): Promise<OperationResult<Started | AlreadyRunning>> {
  const { input, cwd, trace, runner, signal, probe, onContext } = dependencies;
  const { notice = () => {}, question = () => Promise.resolve(succeed(null)) } = dependencies;
  const named = input.workspace !== undefined && input.workspace !== 'default';

  // A named workspace lives under the workspaces root, found from the project, not from --root;
  // profiles come from ace.yaml only.
  if (input.root !== undefined || input.profiles.length) {
    const flag = input.root !== undefined ? '--root' : '--profile';

    return refuseArguments(trace, `${flag} does not go with up.`);
  }

  if (!named && Object.keys(input.branches).length > 0) {
    return refuseArguments(trace, branchProblem);
  }

  const cancellation = new AbortController();
  const progress: UpProgress = {};

  const upSignal = AbortSignal.any([signal, cancellation.signal]);
  const docker = createDocker({ runner, signal: upSignal });

  const request = {
    runner,
    signal: upSignal,
    git: createGit({ runner, signal: upSignal }),
    docker,
    lastingDocker: createDocker({ runner, signal: new AbortController().signal }),
    compose: createCompose({ runner, signal: upSignal }),
    inspection: createDockerInspection({ docker, signal: upSignal }),
    cancel: () => cancellation.abort(),
    probe,
    notice,
    located: (workspace: Reached) => locate(progress, workspace, onContext),
    directory: cwd,
    workspace: input.workspace,
    variant: requestedVariant(input),
    branches: input.branches,
    services: input.services,
    build: input.build ?? false,
    seedStrategy: input.seedStrategy,
    confirmSeedCopy: input.force === true,
  };

  const refused = noted(trace, await attempt(trace, () => Up.execute(request)));

  if (refused.success || refused.errors[0].id !== 'volume_seed_confirmation_required') {
    return refused;
  }

  const confirmed = await askedToContinue(
    input,
    question,
    'Seeding needs a full copy, and Ace stops the service of the workspace it copies from ' +
      'until the copy is done (minutes for a large volume).\n',
  );

  if (!confirmed.success) {
    return confirmed;
  }

  // Nobody to ask keeps the refusal; a terminal that said no ends it as declined, with the same
  // report.
  if (confirmed.data === null) {
    return refused;
  }

  if (!confirmed.data) {
    return fail('volume_seed_declined');
  }

  // The refused call seeded some volumes first; the second one skips those, so they are added to
  // its answer and leave the report, where the refusal put them.
  const { report } = trace;
  const earlier = (report.seeded as SeededVolume[] | undefined) ?? [];

  delete report.seeded;

  const done = noted(
    trace,
    await attempt(trace, () =>
      Up.execute({ ...request, confirmSeedCopy: true, resume: progress.reached }),
    ),
  );

  if (done.success && 'seeded' in done.data) {
    return succeed({ ...done.data, seeded: [...earlier, ...done.data.seeded] });
  }

  return done;
}

// The workspace `Up` reached, kept so a second call after the seed question can resume from it.
type UpProgress = { reached?: Reached };

function locate(
  progress: UpProgress,
  workspace: Reached,
  onContext: (context: DerivedContext) => void,
): void {
  Object.assign(progress, { reached: workspace });
  onContext(workspace.context);
}

// The keys of the report an `up` fills, in the order they are written.
const noteKeys: (keyof UpNotes)[] = [
  'childExitCode',
  'setup',
  'builds',
  'readinessUnverified',
  'startupTasks',
];

// The notes of an `up` that went through go to the report; what is left is the command's result.
function noted(
  trace: Trace,
  result: OperationResult<(Started | AlreadyRunning) & UpNotes>,
): OperationResult<Started | AlreadyRunning> {
  if (!result.success) {
    return result;
  }

  const data = { ...result.data };
  const { report } = trace;

  for (const key of noteKeys) {
    if (key in data) {
      report[key] = data[key];
      delete data[key];
    }
  }

  return succeed(data);
}
