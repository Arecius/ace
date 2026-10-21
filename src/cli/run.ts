import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createProcessRunner, type ProcessRunner } from '@/infrastructure/process.ts';
import { createSelect, type DerivedContext } from '@/workspaces/operations/derive.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createPlan } from '@/stacks/operations/plan.ts';
import { createPlan as createTaskPlan } from '@/tasks/operations/plan.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createPlanSetup } from '@/projects/operations/plan-setup.ts';
import { createSetup } from '@/projects/operations/setup.ts';
import { createWorkspace, listWorkspaces, removeWorkspace, workspacePath } from './workspaces.ts';
import {
  deriveContext,
  type Probe,
  runOpen,
  runRestart,
  runStack,
  runStart,
  stackArgumentsValid,
  stackOperations,
} from './stacks.ts';
import { runUp } from './up.ts';
import { runExec, runTask } from './tasks.ts';
import { runDoctor } from './doctor.ts';
import { runSkillInstall } from './skill.ts';
import { parseArguments, type Arguments } from './arguments.ts';
import { exitCode, renderEnvelope, type Envelope } from './output.ts';

type RunOptions = {
  args: string[];
  cwd: string;
  environment: Record<string, never>;
  stdout: (output: string) => void;
  stderr: (output: string) => void;
  runner?: ProcessRunner;
  signal?: AbortSignal;
  // Host port probe; tests inject one so port choice does not depend on the machine.
  probe?: Probe;
};

// Grouped by what people reach for; each entry is [usage after `ace `, what it does].
const helpSections: Array<[string, Array<[string, string]>]> = [
  [
    'Start and work',
    [
      ['up [service ...] [--branch repo:branch]', 'Set up, start the stack, run startup tasks'],
      ['open [endpoint] [--print]', 'Open an endpoint in the browser, or print its URL'],
      ['restart [service ...]', 'Restart containers'],
      ['start [service ...]', 'Start in the foreground (no --json)'],
    ],
  ],
  [
    'Tasks',
    [
      ['run [task] [-- args...]', 'List the tasks, or run one'],
      ['task <task> [-- args...]', 'Run a task (same as ace run <task>)'],
      ['exec <service> -- command [args...]', 'Run a command in a running service'],
    ],
  ],
  [
    'Stack',
    [
      ['stack up [service ...]', 'Start containers (the stack part of ace up)'],
      ['stack stop [service ...]', 'Stop containers'],
      ['stack down', 'Remove containers and networks, keep data volumes'],
      ['stack status', 'Show the state of each service'],
      ['stack logs [service] [--tail <count>] [--follow]', 'Show logs'],
    ],
  ],
  [
    'Workspaces',
    [
      [
        'workspace create <name> [--branch repo:branch]',
        'Create a named workspace, do not start it',
      ],
      ['workspace list', 'List the workspaces and the state of their stacks'],
      ['workspace path <name>', "Print a workspace's folder (no --json)"],
      [
        'workspace remove <name> [--delete-data] [--discard-source] [--yes]',
        'Remove a named workspace',
      ],
    ],
  ],
  [
    'Setup and preview',
    [
      ['setup [--offline]', 'Clone missing repositories, copy missing env files'],
      ['plan up [service ...]', 'Show what ace up would start, with the ports'],
      ['plan setup [--offline]', 'Show what ace setup would do'],
      ['plan task <task>', 'Show what a task would run'],
    ],
  ],
  [
    'Tools',
    [
      ['doctor', 'Report tools, workspaces, orphan stacks and bad markers'],
      ['skill install', 'Link the Ace skill into Claude Code and Codex'],
    ],
  ],
];

const helpOptions: Array<[string, string]> = [
  ['-w, --workspace <name>', 'Use a named workspace instead of the default one'],
  ['--json', 'Print one JSON envelope instead of readable output'],
  ['--quiet', 'Do not print progress on stderr'],
  ['-h, --help', 'Show this help'],
];

function renderHelp(): string {
  // Usages longer than the column go on their own line, with the description below them.
  const column = 44;

  const entry = (usage: string, text: string) =>
    usage.length <= column - 5
      ? `  ${usage.padEnd(column - 2)}${text}`
      : `  ${usage}\n${' '.repeat(column)}${text}`;

  return [
    'Ace — isolated Docker Compose workspaces',
    '',
    'Usage: ace <command> [options]',
    ...helpSections.flatMap(([title, commands]) => [
      '',
      `${title}:`,
      ...commands.map(([usage, text]) => entry(usage, text)),
    ]),
    '',
    'Options:',
    ...helpOptions.map(([usage, text]) => entry(usage, text)),
    '',
    'Ace finds the project from the current folder (the nearest ace.yaml).',
  ].join('\n');
}

const help = renderHelp();

export async function runCli({
  args,
  cwd,
  stdout,
  stderr,
  runner = createProcessRunner(),
  signal = new AbortController().signal,
  probe,
}: RunOptions): Promise<number> {
  const parsed = parseArguments(args);
  const invocationId = crypto.randomUUID();

  const envelope: Envelope = {
    schemaVersion: 1,
    invocationId,
    projectId: null,
    workspace: null,
    operation: 'CLI.Parse',
    result: fail('arguments_invalid'),
    report: {},
  };

  if (!parsed.success) {
    envelope.result = parsed;
    stdout(renderEnvelope(envelope, args.includes('--json')));

    return exitCode(parsed);
  }

  const input = parsed.data;

  if (input.help || input.command.length === 0 || input.command[0] === 'help') {
    stdout(
      input.json ? renderEnvelope({ ...envelope, result: succeed({ help }) }, true) : `${help}\n`,
    );

    return 0;
  }

  const trace: Trace = {
    invocationId,
    projectId: null,
    workspaceId: null,
    report: envelope.report,
    emit: (event) => {
      if (!input.quiet) {
        stderr(`${JSON.stringify(event)}\n`);
      }
    },
    output: (text) => {
      if (!input.quiet) {
        stderr(text);
      }
    },
  };

  try {
    Object.assign(envelope, await dispatch({ input, cwd, trace, runner, signal, probe }));
  } catch (error) {
    const permissionDenied =
      error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied;

    if (error instanceof DOMException && error.name === 'AbortError') {
      envelope.result = fail('operation_cancelled');
    } else {
      envelope.result = fail(permissionDenied ? 'permission_required' : 'internal_error');
    }
  }

  const printsPath = input.command[0] === 'workspace' && input.command[1] === 'path';
  const printsURL = input.command[0] === 'open' && input.print;

  if (printsPath && envelope.result.success && !input.json) {
    stdout(`${envelope.result.data}\n`);
  } else if (printsURL && envelope.result.success && !input.json) {
    stdout(`${(envelope.result.data as { url: string }).url}\n`);
  } else {
    stdout(renderEnvelope(envelope, input.json));
  }

  return exitCode(envelope.result);
}

type DispatchOptions = {
  input: Arguments;
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
};

async function dispatch({
  input,
  cwd,
  trace,
  runner,
  signal,
  probe,
}: DispatchOptions): Promise<Pick<Envelope, 'operation' | 'result' | 'projectId' | 'workspace'>> {
  let operationName = 'CLI.Execute';
  let projectId: string | null = null;
  let workspaceName: string | null = null;

  function complete(result: OperationResult<unknown>) {
    return {
      operation: operationName,
      result,
      projectId,
      workspace: workspaceName,
    };
  }

  const [command, action, ...operands] = input.command;

  const planningTask = command === 'plan' && action === 'task';
  // `ace run <action>` is `ace task <action>` under the unified action syntax.
  const runningTask = (command === 'task' || command === 'run') && action !== undefined;
  const listingActions = command === 'run' && action === undefined;
  const executing = command === 'exec';
  const planningSetup = command === 'plan' && action === 'setup';
  const creating = command === 'workspace' && action === 'create';
  const settingUp = command === 'setup';
  const opening = command === 'open';
  const readingLogs = command === 'stack' && action === 'logs';
  const removing = command === 'workspace' && action === 'remove';
  const diagnosing = command === 'doctor';
  const upping = command === 'up';
  const restarting = command === 'restart';
  const starting = command === 'start';
  const installingSkill = command === 'skill' && action === 'install';

  const creationOptions =
    input.root ||
    input.services.length ||
    Object.keys(input.branches).length ||
    input.profiles.length ||
    input.offline;

  if (creationOptions && !creating && !settingUp && !planningSetup && !upping) {
    return complete(fail('arguments_invalid'));
  }

  const forwarding = planningTask || runningTask || executing;

  const standalone =
    settingUp || opening || diagnosing || upping || restarting || starting || installingSkill;

  if ((input.forwarded.length && !forwarding) || (!action && !standalone && !listingActions)) {
    return complete(fail('arguments_invalid'));
  }

  // Only these workspace actions exist.
  const workspaceActions = ['create', 'list', 'path', 'remove'];

  if (command === 'project' || (command === 'workspace' && !workspaceActions.includes(action))) {
    return complete(fail('arguments_invalid'));
  }

  // The removal flags belong to `workspace remove` alone.
  if ((input['delete-data'] || input['discard-source']) && !removing) {
    return complete(fail('arguments_invalid'));
  }

  if (executing && (operands.length !== 0 || !input.forwarded.length)) {
    return complete(fail('arguments_invalid'));
  }

  if ((input.print && !opening) || ((input.follow || input.tail !== undefined) && !readingLogs)) {
    return complete(fail('arguments_invalid'));
  }

  if (
    ((settingUp || diagnosing) && action !== undefined) ||
    (planningSetup && operands.length !== 0)
  ) {
    return complete(fail('arguments_invalid'));
  }

  // The skill roots belong to the user, not to a project or workspace.
  if (command === 'skill' && (!installingSkill || operands.length !== 0 || input.workspace)) {
    return complete(fail('arguments_invalid'));
  }

  const stacking = command === 'stack' && Object.hasOwn(stackOperations, action);

  if (command === 'stack' && !stacking) {
    return complete(fail('arguments_invalid'));
  }

  // The stack commands run on a context derived from the directory.
  if (upping || stacking || opening || restarting || starting) {
    if ((stacking && !stackArgumentsValid(action, operands)) || (opening && operands.length)) {
      return complete(fail('arguments_invalid'));
    }

    const onContext = (derived: DerivedContext) => {
      projectId = derived.manifest.project.id;
      workspaceName = derived.workspaceName;
    };

    if (upping) {
      operationName = 'CLI.Up';

      // `ace up [service ...]`: operands after the command are services to start.
      const positional = action === undefined ? [] : [action, ...operands];

      return complete(
        await runUp({
          input: { ...input, services: [...input.services, ...positional] },
          cwd,
          trace,
          runner,
          signal,
          probe,
          onContext,
        }),
      );
    }

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    const { data: context } = derived;
    onContext(context);

    const stack = {
      input,
      context,
      trace: { ...trace, projectId: context.manifest.project.id },
      runner,
      signal,
    };

    if (stacking) {
      operationName = stackOperations[action];

      return complete(await runStack(stack));
    }

    if (opening) {
      operationName = 'Stacks.Open';

      return complete(await runOpen(stack));
    }

    if (restarting) {
      operationName = 'Stacks.Restart';

      return complete(await runRestart(stack));
    }

    // `ace start [service ...]` runs attached to the terminal.
    operationName = 'Stacks.Start';

    return complete(await runStart(stack));
  }

  // Tasks, setup and their plans also run on the derived context.
  const planningTaskNow = planningTask && operands.length === 1;
  const settingUpNow = (settingUp || planningSetup) && operands.length === 0;

  if (planningTaskNow || runningTask || executing || listingActions || settingUpNow) {
    const onSelected = (selected: { manifest: Manifest; workspaceName: string }) => {
      projectId = selected.manifest.project.id;
      workspaceName = selected.workspaceName;
    };

    // Reading the manifest needs no Docker: listing actions and setting up only select the workspace.
    if (listingActions || settingUpNow) {
      operationName = 'Projects.Setup.Plan';

      if (listingActions) {
        operationName = 'Tasks.List';
      } else if (settingUp) {
        operationName = 'Projects.Setup';
      }

      const selected = await createSelect({ trace }).execute({
        directory: cwd,
        workspace: input.workspace,
      });

      if (!selected.success) {
        return complete(selected);
      }

      onSelected(selected.data);

      if (listingActions) {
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

      const setupTrace = { ...trace, projectId: selected.data.manifest.project.id };
      const setupInput = { project: selected.data.project, offline: input.offline };

      return complete(
        await (
          settingUp
            ? createSetup({ trace: setupTrace, runner, signal })
            : createPlanSetup({ trace: setupTrace })
        ).execute(setupInput),
      );
    }

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    const { data: context } = derived;
    onSelected(context);

    const taskCommand = {
      input,
      context,
      trace: { ...trace, projectId: context.manifest.project.id },
      runner,
      signal,
    };

    if (planningTaskNow) {
      operationName = 'Tasks.Plan';

      return complete(
        await createTaskPlan({
          compose: createCompose({ runner, signal, trace }),
          trace: taskCommand.trace,
        }).execute({ context, task: operands[0], forwarded: input.forwarded }),
      );
    }

    if (executing) {
      operationName = 'Tasks.Exec';

      return complete(await runExec(taskCommand));
    }

    operationName = 'Tasks.Run';

    return complete(await runTask({ ...taskCommand, task: action as string }));
  }

  if (installingSkill) {
    operationName = 'Skills.Install';

    return complete(
      await runSkillInstall({
        home: Deno.env.get('HOME'),
        codexHome: Deno.env.get('CODEX_HOME'),
        runner,
        signal,
        output: trace.output,
      }),
    );
  }

  if (diagnosing) {
    operationName = 'Diagnostics.Doctor';

    return complete(await runDoctor({ cwd, trace, runner, signal, probe }));
  }

  if (command === 'workspace') {
    const workspaceCommand = { input, cwd, trace, runner, signal };
    operationName = `Workspaces.${action[0].toUpperCase()}${action.slice(1)}`;

    if (creating) {
      workspaceName = operands[0] ?? null;

      return complete(await createWorkspace(workspaceCommand));
    }

    if (removing) {
      workspaceName = operands[0] ?? null;

      return complete(await removeWorkspace(workspaceCommand));
    }

    if (action === 'path') {
      workspaceName = operands[0] ?? null;

      return complete(await workspacePath(workspaceCommand));
    }

    return complete(
      operands.length ? fail('arguments_invalid') : await listWorkspaces(workspaceCommand),
    );
  }

  if (command === 'plan' && action === 'up') {
    operationName = 'Stacks.Plan';

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    projectId = derived.data.manifest.project.id;
    workspaceName = derived.data.workspaceName;

    return complete(
      await createPlan({ compose: createCompose({ runner, signal, trace }), trace }).execute({
        context: derived.data,
        services: operands,
      }),
    );
  }

  return complete(fail('arguments_invalid'));
}
