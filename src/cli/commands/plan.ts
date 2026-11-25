import type { Call, Handler, Outcome } from './call.ts';
import { deployCommand, opsCommand } from './deploys.ts';
import { planUpCommand } from './stacks.ts';
import { taskCommand } from './tasks.ts';

// `ace plan task <task>` takes exactly the task; any other count of words is not a plan Ace knows.
function planTaskCommand(call: Call): Outcome | Promise<Outcome> {
  return call.operands.length === 1
    ? taskCommand(call)
    : call.refuse(`Unknown command ${call.command}.`);
}

const plans: Record<string, Handler> = {
  up: planUpCommand,
  task: planTaskCommand,
  deploy: deployCommand,
  ops: opsCommand,
};

// `ace plan up|task|deploy|ops`: what the command of the same name would do.
export function planCommand(call: Call): Outcome | Promise<Outcome> {
  return plans[call.action](call);
}
