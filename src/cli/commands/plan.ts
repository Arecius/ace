import type { Call, Handler, Outcome } from './call.ts';
import { deployCommand, opsCommand } from './deploys.ts';
import { planInitCommand } from './init.ts';
import { planUpCommand } from './stacks.ts';
import { taskCommand } from './tasks.ts';

// `ace plan task <task>` takes exactly the task.
function planTaskCommand(call: Call): Outcome | Promise<Outcome> {
  const { operands } = call;

  if (operands.length === 1) {
    return taskCommand(call);
  }

  return call.refuse(
    operands.length
      ? `plan task takes one task, but got ${operands.join(', ')}.`
      : 'The task to plan is missing.',
  );
}

const plans: Record<string, Handler> = {
  up: planUpCommand,
  task: planTaskCommand,
  deploy: deployCommand,
  ops: opsCommand,
  init: planInitCommand,
};

// `ace plan up|task|deploy|ops|init`: what the command of the same name would do.
export function planCommand(call: Call): Outcome | Promise<Outcome> {
  return plans[call.action](call);
}
