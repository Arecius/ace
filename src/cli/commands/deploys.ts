import { attempt } from '@/core/operation.ts';
import { createDeployHelp, createOpsHelp } from '@/deploys/operations/ops/help.ts';
import { createList as createOpsList } from '@/deploys/operations/ops/list.ts';
import { missingFirst } from '../arguments.ts';
import { listDeploys, planDeploy, runDeploy } from '../deploys.ts';
import { planOps, runOps } from '../ops.ts';
import type { Call, Outcome } from './call.ts';

// `ace deploy`, `ace deploys` and `ace plan deploy`. A deploy is of the project's checkout,
// whichever workspace it is run from.
export async function deployCommand(call: Call): Promise<Outcome> {
  const { input, command, operands, trace, runner, signal, abandon, now } = call;
  const { notice, showHistory, warn, refuse, complete } = call;
  const planning = command === 'plan';
  const listing = command === 'deploys';
  const [environment, ref, ...rest] = planning ? operands : input.command.slice(1);

  if (input.workspace) {
    return refuse(`${command} always uses the project's own checkout: drop -w.`);
  }

  const extra = listing ? [ref, ...rest].filter(Boolean) : rest;

  if (extra.length) {
    return refuse(`Unexpected argument ${extra[0]}.`);
  }

  if (!listing && !environment) {
    return refuse(missingFirst.deploy);
  }

  if (!listing && !ref) {
    return refuse('The version or branch to deploy is missing.');
  }

  call.performs(
    {
      plan: 'Deploys.Plan',
      deploy: 'Deploys.Run',
      deploys: 'Deploys.List',
    }[command] as string,
  );

  const selected = await call.select('default');

  if (!selected.success) {
    return complete(selected);
  }

  const deployment = {
    context: selected.data,
    trace: { ...trace, projectId: selected.data.manifest.project.id },
    runner,
    signal,
  };

  if (listing) {
    return complete(await listDeploys({ ...deployment, environment, show: showHistory, warn }));
  }

  const target = { ...deployment, environment, ref, forwarded: input.forwarded };

  return complete(
    await (planning ? planDeploy(target) : runDeploy({ ...target, abandon, now, notice })),
  );
}

// `ace ops` and `ace plan ops`. Ops run from the project's checkout, whichever workspace they are
// started in, and a plan reads what a run would read.
export async function opsCommand(call: Call): Promise<Outcome> {
  const { input, command, operands, trace, runner, signal, ask } = call;
  const { holdsTerminal, inputIsTerminal, refuse, complete } = call;
  const planning = command === 'plan';
  const [environment, task, ...rest] = planning ? operands : input.command.slice(1);

  if (input.workspace) {
    return refuse(`${command} always uses the project's own checkout: drop -w.`);
  }

  if (rest.length) {
    return refuse(`Unexpected argument ${rest[0]}.`);
  }

  if (planning && !task) {
    return refuse('The task to plan is missing.');
  }

  if (planning) {
    call.performs('Ops.Plan');
  } else {
    call.performs(task ? 'Ops.Run' : 'Ops.List');
  }

  const selected = await call.select('default');

  if (!selected.success) {
    return complete(selected);
  }

  const context = selected.data;
  const opsTrace = { ...trace, projectId: context.manifest.project.id };

  if (!task) {
    return complete(
      await attempt(opsTrace, () =>
        createOpsList({ trace: opsTrace }).execute({ context, environment }),
      ),
    );
  }

  const target = { input, context, trace: opsTrace, environment, task };

  return complete(
    await (planning
      ? planOps({ ...target, inputIsTerminal })
      : runOps({ ...target, runner, signal, ask, holdsTerminal, inputIsTerminal })),
  );
}

// `ace help deploy <environment>` and `ace help ops <environment> <task>` read the checkout the
// command is run in, which needs nothing but the files.
export async function helpCommand(call: Call): Promise<Outcome> {
  const { input, operands, trace, complete } = call;
  const [environment, task] = operands;

  call.performs(task ? 'Ops.Help' : 'Deploys.Help');

  const selected = await call.select(input.workspace);

  if (!selected.success) {
    return complete(selected);
  }

  const helpInput = { context: selected.data, environment };
  const helpTrace = { ...trace, projectId: selected.data.manifest.project.id };

  return complete(
    await (task
      ? attempt(helpTrace, () =>
          createOpsHelp({ trace: helpTrace }).execute({ ...helpInput, task }),
        )
      : attempt(helpTrace, () => createDeployHelp({ trace: helpTrace }).execute(helpInput))),
  );
}
