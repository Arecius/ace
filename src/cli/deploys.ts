import type { NoticeSink } from '@/core/notice.ts';
import { type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { Deploy } from '@/deploys/operations/deploy.ts';
import { type DeployHistory, List } from '@/deploys/operations/list.ts';
import { Plan } from '@/deploys/operations/plan.ts';
import { Status } from '@/deploys/operations/status.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type DeployCommand = {
  context: ResolveOutput;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

type DeployTarget = DeployCommand & { environment: string; ref: string; forwarded: string[] };

type DeployRun = DeployTarget & {
  // Aborted by a second signal, which gives up the push a cancelled deploy still makes.
  abandon: AbortSignal;
  now: () => Date;
  notice: NoticeSink;
};

type DeployListing = DeployCommand & {
  environment?: string;
  show: (history: DeployHistory) => void;
  warn: (warning: string) => void;
};

// A deploy, status or ops script has its own session, so a closed terminal reaches it only through
// Ace.
export async function untilHangup<T>(
  signal: AbortSignal,
  body: (cancelled: AbortSignal) => Promise<T>,
): Promise<T> {
  const hangup = new AbortController();
  const abort = hangup.abort.bind(hangup);

  Deno.addSignalListener('SIGHUP', abort);

  try {
    return await body(AbortSignal.any([signal, hangup.signal]));
  } finally {
    Deno.removeSignalListener('SIGHUP', abort);
  }
}

// The deploy itself, run until `cancelled` aborts it.
async function deployUntilCancelled(
  command: DeployRun,
  cancelled: AbortSignal,
): Promise<OperationResult<unknown>> {
  const { context, trace, runner, environment, ref, forwarded, abandon, now, notice } = command;
  const git = createGit({ runner, signal: cancelled });
  // Cleanup must still run after the caller's signal aborts the deploy.
  const cleanupGit = createGit({ runner, signal: new AbortController().signal });
  // So must the tag push, until the caller gives that up too.
  const tagGit = createGit({ runner, signal: abandon });

  const deployed = await attempt(trace, () =>
    Deploy.execute({
      git,
      cleanupGit,
      tagGit,
      runner,
      signal: cancelled,
      now,
      notice,
      context,
      environment,
      ref,
      forwarded,
    }),
  );

  if (!deployed.success) {
    return deployed;
  }

  // The report of a deploy that went through holds what that of a refused one does: the exit
  // code, the deploy and what the cleanup left. The result is the deploy alone.
  const { cleanup, ...deploy } = deployed.data;

  Object.assign(trace.report, {
    childExitCode: deploy.exitCode,
    deploy,
    cleanupRemaining: cleanup.remaining,
    cleanupHelperComplete: cleanup.helperComplete,
  });

  return succeed(deploy);
}

export function runDeploy(command: DeployRun): Promise<OperationResult<unknown>> {
  return untilHangup(command.signal, (cancelled) => deployUntilCancelled(command, cancelled));
}

export function planDeploy(command: DeployTarget): Promise<OperationResult<unknown>> {
  const { context, trace, runner, signal, environment, ref, forwarded } = command;

  return attempt(trace, () =>
    Plan.execute({
      git: createGit({ runner, signal }),
      context,
      environment,
      ref,
      forwarded,
    }),
  );
}

// The history, then the status script of the environment, run until `cancelled` aborts it.
async function listUntilCancelled(
  command: DeployListing,
  cancelled: AbortSignal,
): Promise<OperationResult<unknown>> {
  const { context, trace, runner, environment, show, warn } = command;
  const git = createGit({ runner, signal: cancelled });

  const history = await attempt(trace, () => List.execute({ git, context, environment }));

  if (!history.success) {
    return history;
  }

  const status = environment ? context.manifest.deploy[environment].status : undefined;

  if (!environment || status === undefined) {
    return succeed({ ...history.data, status: null });
  }

  show(history.data);

  const ran = await attempt(trace, () =>
    Status.execute({
      runner,
      signal: cancelled,
      context,
      environment,
      status,
    }),
  );

  if (!ran.success) {
    return ran;
  }

  if (ran.data.warning) {
    warn(ran.data.warning);
  }

  return succeed({ ...history.data, status: ran.data });
}

// The history, then the environment's status script. The history is handed to `show` first when a
// script is about to run, so its output follows the history and the result is never held up by it.
export function listDeploys(command: DeployListing): Promise<OperationResult<unknown>> {
  return untilHangup(command.signal, (cancelled) => listUntilCancelled(command, cancelled));
}
