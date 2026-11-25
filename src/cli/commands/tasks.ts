import { attempt, succeed } from '@/core/operation.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import { createSlots } from '@/slots/operations/list.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createPlan as createTaskPlan } from '@/tasks/operations/plan.ts';
import { runExec, runTask } from '../tasks.ts';
import type { Call, Outcome } from './call.ts';

// `ace run [task]`, `ace exec` and `ace plan task <task>`. Tasks and their plans run on the
// derived context.
export async function taskCommand(call: Call): Promise<Outcome> {
  const { input, command, action, operands, trace, runner, signal, abandon } = call;
  const { notice, cleanupTimeoutMs, inputIsTerminal, complete } = call;

  // Reading the manifest needs no Docker: listing actions only selects the workspace.
  if (command === 'run' && action === undefined) {
    call.performs('Tasks.List');

    const selected = await call.select(input.workspace);

    if (!selected.success) {
      return complete(selected);
    }

    const actions = Object.entries(selected.data.manifest.tasks)
      .map(([name, { mode, interactive, script }]) => ({
        name,
        mode,
        interactive,
        ...(script === undefined ? {} : { script }),
      }))
      .sort((left, right) => (left.name < right.name ? -1 : 1));

    return complete(succeed(actions));
  }

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  const { data: context } = derived;

  const target = {
    input,
    context,
    trace: { ...trace, projectId: context.manifest.project.id },
    runner,
    signal,
  };

  if (command === 'plan') {
    call.performs('Tasks.Plan');

    return complete(
      await attempt(target.trace, () =>
        createTaskPlan({
          compose: createCompose({ runner, signal, trace }),
          trace: target.trace,
        }).execute({ context, task: operands[0], forwarded: input.forwarded }),
      ),
    );
  }

  if (command === 'exec') {
    call.performs('Tasks.Exec');

    return complete(await runExec(target, { inputIsTerminal }));
  }

  call.performs('Tasks.Run');

  return complete(await runTask({ ...target, task: action, abandon, notice, cleanupTimeoutMs }));
}

// `ace slots`: the pool belongs to the user, not to a project or workspace.
export async function slotsCommand(call: Call): Promise<Outcome> {
  const { input, trace, runner, signal, refuse, complete } = call;

  call.performs('Slots.List');

  if (input.workspace) {
    return refuse('slots takes no -w: the slots are shared by every project and workspace.');
  }

  return complete(
    await attempt(trace, () =>
      createSlots({
        docker: createDocker({ runner, signal }),
        slotsDir: () => slotPoolDir(),
        trace,
      }).execute(undefined),
    ),
  );
}
