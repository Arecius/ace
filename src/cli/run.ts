import { resolve, isAbsolute } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { createProcessRunner, type ProcessRunner } from '@/infrastructure/process.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createPlan } from '@/stacks/operations/plan.ts';
import { createPlan as createTaskPlan } from '@/tasks/operations/plan.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createPlanSetup } from '@/projects/operations/plan-setup.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { createSetup } from '@/projects/operations/setup.ts';
import { resolveContext } from '@/projects/resolve.ts';
import { createWorkspace } from './workspaces.ts';
import { runOpen, runStack, stackOperations } from './stacks.ts';
import { parseArguments, type Arguments } from './arguments.ts';
import { exitCode, renderEnvelope, type Envelope } from './output.ts';

type RunOptions = {
  args: string[];
  cwd: string;
  environment: { ACE_PROJECT?: string; ACE_WORKSPACE?: string };
  stateDirectory: string;
  stdout: (output: string) => void;
  stderr: (output: string) => void;
  runner?: ProcessRunner;
  signal?: AbortSignal;
};

const help = [
  'Ace — isolated Docker Compose workspaces',
  '',
  'ace project register <manifest> [--json]',
  'ace project list [--json]',
  'ace setup [--project <installation>] [--offline] [--json]',
  'ace workspace create <name> [--services a,b] [--branch repo:branch] [--root path]',
  'ace workspace expand <name> --services a,b',
  'ace workspace list [--project <installation>] [--json]',
  'ace workspace path <name> [--project <installation>]',
  'ace plan setup [--project <installation>] [--offline] [--json]',
  'ace plan up [service ...] [--project <installation>] [-w <workspace>] [--json]',
  'ace plan task <task> [--project <installation>] [-w <workspace>] [--json] [-- args...]',
  'ace stack up [service ...] [-w <workspace>] [--json]',
  'ace stack stop [service ...] [-w <workspace>] [--json]',
  'ace stack down [-w <workspace>] [--json]',
  'ace stack status [-w <workspace>] [--json]',
  'ace stack logs [service] [--tail <count>] [--follow] [-w <workspace>] [--json]',
  'ace open [endpoint] --print [-w <workspace>] [--json]',
].join('\n');

export async function runCli({
  args,
  cwd,
  environment,
  stateDirectory,
  stdout,
  stderr,
  runner = createProcessRunner(),
  signal = new AbortController().signal,
}: RunOptions): Promise<number> {
  const parsed = parseArguments(args);
  const invocationId = crypto.randomUUID();

  const envelope: Envelope = {
    schemaVersion: 1,
    invocationId,
    projectId: null,
    installationId: null,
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
    if (isAbsolute(stateDirectory)) {
      const response = await dispatch({
        input,
        cwd,
        environment,
        stateDirectory,
        trace,
        runner,
        signal,
      });

      Object.assign(envelope, response);
    } else {
      envelope.result = fail('state_invalid');
    }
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
  const printsURL = input.command[0] === 'open';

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
  environment: RunOptions['environment'];
  stateDirectory: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

async function dispatch({
  input,
  cwd,
  environment,
  stateDirectory,
  trace,
  runner,
  signal,
}: DispatchOptions): Promise<
  Pick<Envelope, 'operation' | 'result' | 'projectId' | 'installationId' | 'workspace'>
> {
  let operationName = 'CLI.Execute';
  let projectId: string | null = null;
  let installationId: string | null = null;
  let workspaceName: string | null = null;

  function complete(result: OperationResult<unknown>) {
    return {
      operation: operationName,
      result,
      projectId,
      installationId,
      workspace: workspaceName,
    };
  }

  const state = createState(stateDirectory);
  const [command, action, ...operands] = input.command;

  const planningTask = command === 'plan' && action === 'task';
  const planningSetup = command === 'plan' && action === 'setup';
  const creating = command === 'workspace' && (action === 'create' || action === 'expand');
  const settingUp = command === 'setup';
  const opening = command === 'open';
  const readingLogs = command === 'stack' && action === 'logs';

  const creationOptions =
    input.root ||
    input.services.length ||
    Object.keys(input.branches).length ||
    input.profiles.length ||
    input.offline;

  if (creationOptions && !creating && !settingUp && !planningSetup) {
    return complete(fail('arguments_invalid'));
  }

  if ((input.forwarded.length && !planningTask) || (!action && !settingUp && !opening)) {
    return complete(fail('arguments_invalid'));
  }

  if ((input.print && !opening) || ((input.follow || input.tail !== undefined) && !readingLogs)) {
    return complete(fail('arguments_invalid'));
  }

  if ((settingUp && action !== undefined) || (planningSetup && operands.length !== 0)) {
    return complete(fail('arguments_invalid'));
  }

  if (command === 'project' && action === 'register') {
    if (operands.length !== 1) {
      return complete(fail('arguments_invalid'));
    }

    operationName = 'Projects.Register';

    const result = await createRegister({ state, trace, signal }).execute({
      manifestPath: resolve(cwd, operands[0]),
    });

    if (result.success) {
      projectId = result.data.projectId;
      installationId = result.data.installationId;
    }

    return complete(result);
  }

  if (command === 'project' && action === 'list' && operands.length === 0) {
    operationName = 'Projects.List';
    const registry = await state.read();

    return complete(
      registry.success ? succeed(Object.values(registry.data.installations)) : registry,
    );
  }

  let workspaceSelection = input.workspace;

  if (creating) {
    workspaceSelection = 'default';
  } else if (command === 'workspace' && action === 'path') {
    [workspaceSelection] = operands;
  }

  const selected = await resolveContext({
    state,
    cwd,
    environment,
    projectSelection: input.project,
    workspaceSelection,
  });

  if (!selected.success) {
    return complete(selected);
  }

  const { installation, project, workspace } = selected.data;
  projectId = installation.projectId;
  installationId = installation.id;
  workspaceName = workspace?.name ?? 'default';

  const selectedTrace = {
    ...trace,
    projectId: installation.projectId,
    workspaceId: workspace?.id ?? null,
  };

  if (creating) {
    operationName = 'Workspaces.Create';
    workspaceName = operands[0] ?? null;

    return complete(
      await createWorkspace({
        input,
        installation,
        state,
        trace: selectedTrace,
        runner,
        signal,
        cwd,
      }),
    );
  }

  if (settingUp && operands.length === 0) {
    operationName = 'Projects.Setup';
    workspaceName = null;

    return complete(
      await createSetup({ state, trace: selectedTrace, runner, signal }).execute({
        project,
        offline: input.offline,
      }),
    );
  }

  if (planningSetup && operands.length === 0) {
    operationName = 'Projects.Setup.Plan';
    workspaceName = null;

    return complete(
      await createPlanSetup({ trace: selectedTrace }).execute({
        project,
        offline: input.offline,
      }),
    );
  }

  if (command === 'workspace' && action === 'list' && operands.length === 0) {
    operationName = 'Workspaces.List';
    const registry = await state.read();

    return complete(
      registry.success
        ? succeed(
            Object.values(registry.data.workspaces).filter(
              (entry) => entry.installationId === installation.id,
            ),
          )
        : registry,
    );
  }

  if (command === 'workspace' && action === 'path' && operands.length === 1) {
    operationName = 'Workspaces.Path';

    return complete(succeed(workspace?.root ?? installation.primaryRoot));
  }

  if (command === 'plan' && action === 'up') {
    operationName = 'Stacks.Plan';
    const compose = createCompose({ runner, signal, stateDirectory, trace: selectedTrace });

    const result = await createPlan({ state, compose, trace: selectedTrace }).execute({
      installation,
      project,
      workspace,
      services: operands,
    });

    return complete(result);
  }

  if (planningTask && operands.length === 1) {
    operationName = 'Tasks.Plan';
    const compose = createCompose({ runner, signal, stateDirectory, trace: selectedTrace });

    const result = await createTaskPlan({ state, compose, trace: selectedTrace }).execute({
      installation,
      project,
      workspace,
      task: operands[0],
      forwarded: input.forwarded,
    });

    return complete(result);
  }

  if (command === 'stack' && Object.hasOwn(stackOperations, action)) {
    operationName = stackOperations[action];

    return complete(
      await runStack({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
    );
  }

  if (opening) {
    operationName = 'Stacks.Open';

    return complete(await runOpen({ input, project, workspace, state, trace: selectedTrace }));
  }

  return complete(fail('command_unavailable'));
}
