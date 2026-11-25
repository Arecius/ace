import { attempt, type OperationResult, succeed } from '@/core/operation.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import {
  type AlreadyRunning,
  branchProblem,
  createUp,
  type Reached,
  type Started,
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
  notice?: (line: string) => void;
  // Asks before a seed that stops another workspace's service; nobody to ask when omitted.
  question?: Question;
};

// `ace up [-w <name>] [service ...]`: brings up the workspace of the directory or the named one
// (created when it does not exist yet), with the default services or the named ones.
export async function runUp({
  input,
  cwd,
  trace,
  runner,
  signal,
  probe,
  onContext,
  notice = () => {},
  question = () => Promise.resolve(succeed(null)),
}: UpDependencies): Promise<OperationResult<Started | AlreadyRunning>> {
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
  let reached: Reached | undefined;

  const Up = createUp({
    runner,
    signal: AbortSignal.any([signal, cancellation.signal]),
    cancel: () => cancellation.abort(),
    probe,
    notice,
    located: (workspace) => {
      reached = workspace;
      onContext(workspace.context);
    },
    trace,
  });

  const request = {
    directory: cwd,
    workspace: input.workspace,
    variant: requestedVariant(input),
    branches: input.branches,
    services: input.services,
    build: input.build ?? false,
    seedStrategy: input.seedStrategy,
    confirmSeedCopy: input.force === true,
  };

  const refused = await attempt(trace, () => Up.execute(request));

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

  if (!confirmed.data) {
    return refused;
  }

  return attempt(trace, () => Up.execute({ ...request, confirmSeedCopy: true, resume: reached }));
}
