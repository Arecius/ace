import { attempt } from '@/cli/attempt.ts';
import { createDocker, createCompose } from '@/docker/docker.ts';
import { workspaceNamePattern } from '@/workspaces/workspaces.ts';
import { ComposeCommand } from '@/stacks/operations/composeCommand.ts';
import { PruneImages } from '@/stacks/operations/pruneImages.ts';
import { PlanUp } from '@/stacks/operations/planUp.ts';
import {
  restoreCopies,
  runOpen,
  runRestart,
  runStack,
  runStart,
  stackArgumentsValid,
  stackOperations,
} from '../stacks.ts';
import { runUp } from '../up.ts';
import type { Call, Outcome } from './call.ts';

// `ace compose <command> [args...]`: any Compose command on the workspace's stack.
export async function composeCommand(call: Call): Promise<Outcome> {
  const { input, trace, runner, signal, complete } = call;

  call.performs('Stacks.Compose');

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  return complete(
    await attempt(trace, () =>
      ComposeCommand.execute({
        compose: createCompose({ runner, signal }),
        context: derived.data,
        argv: input.forwarded,
      }),
    ),
  );
}

// `ace up`, `stop`, `down`, `status`, `logs`, `open`, `restart` and `start`: the stack commands,
// which run on a context derived from the directory.
export async function stackCommand(call: Call): Promise<Outcome> {
  const { input, command, action, operands, cwd, trace, runner, signal, probe } = call;
  const { notice, question, refuse, complete } = call;
  // `ace stop`, `down`, `status` and `logs` name their operation in a table.
  const stacking = Object.hasOwn(stackOperations, command);
  const opening = command === 'open';
  const stackOperands = input.command.slice(1);

  if (stacking && !stackArgumentsValid(command, stackOperands)) {
    return refuse(
      command === 'logs'
        ? `logs takes one service at most, but got ${stackOperands[1]} too.`
        : `${command} takes no service names, but got ${stackOperands[0]}.`,
    );
  }

  if (opening && operands.length) {
    return refuse(`Unexpected argument ${operands[0]}.`);
  }

  if (command === 'up') {
    call.performs('Workspaces.Up');

    // `ace up [service ...]`: operands after the command are services to start.
    const positional = action === undefined ? [] : [action, ...operands];

    const started = await runUp({
      input: { ...input, services: [...input.services, ...positional] },
      cwd,
      trace,
      runner,
      signal,
      probe,
      onContext: call.names,
      notice,
      question,
    });

    return complete(started);
  }

  if (command === 'down') {
    const restored = await restoreCopies({ input, cwd, trace, runner, signal, notice });

    if (!restored.success) {
      return complete(restored);
    }
  }

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  const { data: context } = derived;

  const stack = {
    input,
    context,
    trace: { ...trace, projectId: context.manifest.project.id },
    runner,
    signal,
  };

  if (stacking) {
    call.performs(stackOperations[command]);

    return complete(await runStack(stack));
  }

  if (opening) {
    call.performs('Stacks.Open');

    return complete(await runOpen(stack));
  }

  if (command === 'restart') {
    call.performs('Stacks.Restart');

    return complete(await runRestart(stack));
  }

  // `ace start [service ...]` runs attached to the terminal.
  call.performs('Stacks.Start');

  return complete(await runStart(stack));
}

// `ace images prune`: the images belong to the project; every workspace of it shares them.
export async function imagesCommand(call: Call): Promise<Outcome> {
  const { input, trace, runner, signal, refuse, complete } = call;

  call.performs('Stacks.PruneImages');

  if (input.workspace) {
    return refuse(
      'images prune takes no -w: the images are shared by every workspace of the project.',
    );
  }

  const derived = await call.derive({ namesWorkspace: false });

  if (!derived.success) {
    return complete(derived);
  }

  return complete(
    await attempt(trace, () =>
      PruneImages.execute({
        docker: createDocker({ runner, signal }),
        projectId: derived.data.manifest.project.id,
        composeProject: derived.data.composeProject,
        legacySuffixPattern: workspaceNamePattern,
        legacy: input.legacy,
        dryRun: input['dry-run'],
      }),
    ),
  );
}

// `ace plan up [service ...]`: what `ace up` would clone, copy and start.
export async function planUpCommand(call: Call): Promise<Outcome> {
  const { operands, trace, runner, signal, complete } = call;

  call.performs('Stacks.Plan');

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  return complete(
    await attempt(trace, () =>
      PlanUp.execute({
        compose: createCompose({ runner, signal }),
        context: derived.data,
        services: operands,
      }),
    ),
  );
}
