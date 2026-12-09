// One step in a one-off container: a name of its own, a create-event watch started before
// Compose, the run, and the proof that the container and its name are gone afterwards.
import { reject, Rejection } from '@/core/operation.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { generateOperationLabels } from '@/runs/lib/labels.ts';
import { environmentArguments } from '@/tasks/lib/environment.ts';
import { proveGone } from '@/tasks/lib/stepCleanup.ts';
import {
  cleanupDeadline,
  type Invocation,
  type PlannedTask,
  renamed,
  type RunState,
  type StepEnd,
  type StepOptions,
} from '@/tasks/lib/runState.ts';

export async function runContainer(
  state: RunState,
  context: DerivedContext,
  invocation: Invocation,
  task: PlannedTask,
  environment: Record<string, string>,
  timeoutMs: number,
  {
    steps = state.live,
    operation: operationLabel = state.operationId,
    linePrefix,
    until,
  }: StepOptions = {},
): Promise<void> {
  const { notes, names } = state;
  const runOwner = (await state.owner)!;

  const labelArguments = Object.entries({
    ...generateOperationLabels(operationLabel),
    'dev.ace.owner': runOwner.path,
    'dev.ace.task': state.task,
  }).flatMap(([key, value]) => ['--label', `${key}=${value}`]);

  names.next += 1;
  const name = `${context.composeProject}-${task.service}-${operationLabel}-${names.next}`;

  const argv = [
    'run',
    '--rm',
    '--no-deps',
    ...(task.interactive ? [] : ['-T']),
    ...environmentArguments(environment),
    ...labelArguments,
    '--name',
    name,
    task.service,
    ...task.argv,
  ];

  state.cleanup.deadlines.delete(operationLabel);
  const watch = state.cleanupDocker.watchCreates(context.composeProject, operationLabel, name);
  const interruptedWithoutCreate = new Set<boolean>();
  const onInterrupt = markInterrupt.bind(null, watch, interruptedWithoutCreate);
  const beforeInterrupt = waitBeforeInterrupt.bind(null, state, operationLabel, watch);

  try {
    // Do not submit a create until the daemon acknowledges its live events stream.
    const startupDeadline = Date.now() + state.cleanup.timeoutMs;
    let startupTimer: number | undefined;
    let subscribed = false;

    try {
      subscribed = await Promise.race([
        watch.ready,
        new Promise<boolean>((done) => {
          startupTimer = setTimeout(() => done(false), Math.max(0, startupDeadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(startupTimer);
    }

    if (!subscribed) {
      state.cleanup.deadlines.set(operationLabel, startupDeadline);
      notes.cleanupComplete = false;
      notes.cleanupPending = [...((notes.cleanupPending as string[] | undefined) ?? []), name];

      reject('cleanup_incomplete');
    }

    let result: ProcessOutcome | null = null;
    let refusal: Rejection | null = null;

    try {
      result = await steps.compose.command(
        task.interactive
          ? {
              invocation,
              argv,
              stdin: 'inherit',
              output: 'inherit',
              timeoutMs: null,
              beforeInterrupt,
              onInterrupt,
            }
          : {
              invocation,
              argv,
              stream: true,
              timeoutMs,
              linePrefix,
              until,
              beforeInterrupt,
              onInterrupt,
            },
      );
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      refusal = error;
    }

    {
      let failure: StepEnd = null;

      if (refusal) {
        failure = new Rejection(refusal.errors, { details: refusal.details });
      } else if (result && !processSucceeded(result)) {
        failure = new Rejection(['task_failed'], {
          details: { stderr: '', exitCode: result.exitCode, truncated: false },
        });
      }

      if (result && !processSucceeded(result)) {
        notes.childExitCode = result.exitCode;
      }

      const image =
        invocation.model.services[task.service]?.image ??
        `${context.composeProject}-${task.service}`;

      const complete = await proveGone(state, {
        context,
        operationLabel,
        name,
        image,
        watch,
        result,
        interrupted: interruptedWithoutCreate.has.bind(interruptedWithoutCreate, true),
      });

      if (!complete) {
        notes.cleanupComplete = false;
        notes.cleanupPending = [...((notes.cleanupPending as string[] | undefined) ?? []), name];

        if (!failure) {
          reject('cleanup_incomplete');
        }

        throw renamed(failure, [...failure.errors, 'cleanup_incomplete']);
      }

      if (failure) {
        throw failure;
      }
    }
  } finally {
    await watch.stop(state.cleanup.deadlines.get(operationLabel));
  }
}

function markInterrupt(
  watch: ReturnType<RunState['cleanupDocker']['watchCreates']>,
  interrupted: Set<boolean>,
): void {
  if (!watch.id) {
    interrupted.add(true);
  }
}

async function waitBeforeInterrupt(
  state: RunState,
  operationLabel: string,
  watch: ReturnType<RunState['cleanupDocker']['watchCreates']>,
  exited: Promise<unknown>,
): Promise<void> {
  const deadline = cleanupDeadline(state.cleanup, operationLabel);
  // Leave time for SIGTERM/SIGKILL and ID-verified cleanup within the same bound.
  let timer: number | undefined;

  try {
    await Promise.race([
      watch.created.then(() => (watch.id ? undefined : exited)),
      exited,
      new Promise<void>((done) => {
        timer = setTimeout(done, Math.max(0, deadline - Date.now() - 6000));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
