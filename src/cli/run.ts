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
import { runOpen, runStack, stackOperations, runRestart, runStart } from './stacks.ts';
import { runUp } from './up.ts';
import { runExec, runTask } from './tasks.ts';
import { removeWorkspace } from './remove.ts';
import { runRecover } from './recover.ts';
import { runDoctor } from './doctor.ts';
import { runRefresh } from './refresh.ts';
import { runSkillInstall } from './skill.ts';
import { parseArguments, type Arguments } from './arguments.ts';
import { exitCode, renderEnvelope, type Envelope } from './output.ts';

type RunOptions = {
  args: string[];
  cwd: string;
  environment: Record<string, never>;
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
  'ace setup [--offline] [--json]',
  'ace workspace create <name> [--services a,b] [--branch repo:branch] [--root path]',
  'ace workspace expand <name> --services a,b',
  'ace workspace list [--json]',
  'ace workspace path <name>',
  'ace workspace remove <name> [--delete-data] [--discard-source] [--yes]',
  'ace workspace refresh <name> [--reallocate-ports] [--yes]',
  'ace recover --workspace <name> [--resume | --rollback] [--allow-destructive]',
  'ace doctor [--json]',
  'ace plan setup [--offline] [--json]',
  'ace plan up [service ...] [--json]',
  'ace plan task <task> [--json]',
  'ace run [action] [-w <workspace>] [--json] [-- args...]',
  'ace task <task> [-w <workspace>] [--json] [-- args...]',
  'ace exec <service> [-w <workspace>] [--json] -- command [args...]',
  'ace stack up [service ...] [-w <workspace>] [--json]',
  'ace stack stop [service ...] [-w <workspace>] [--json]',
  'ace stack down [-w <workspace>] [--json]',
  'ace stack status [-w <workspace>] [--json]',
  'ace stack logs [service] [--tail <count>] [--follow] [-w <workspace>] [--json]',
  'ace open [endpoint] [--print] [-w <workspace>] [--json]',
  'ace restart [service ...] [-w <workspace>] [--json]',
  'ace start [service ...] [-w <workspace>]',
  'ace up [-w <workspace>] [service ...] [--branch repo:branch] [--root path] [--json]',
  'ace skill install [--json]',
].join('\n');

export async function runCli({
  args,
  cwd,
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
  stateDirectory: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

async function dispatch({
  input,
  cwd,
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
  // `ace run <action>` is `ace task <action>` under the unified action syntax.
  const runningTask = (command === 'task' || command === 'run') && action !== undefined;
  const listingActions = command === 'run' && action === undefined;
  const executing = command === 'exec';
  const planningSetup = command === 'plan' && action === 'setup';
  const creating = command === 'workspace' && (action === 'create' || action === 'expand');
  const settingUp = command === 'setup';
  const opening = command === 'open';
  const readingLogs = command === 'stack' && action === 'logs';
  const removing = command === 'workspace' && action === 'remove';
  const refreshing = command === 'workspace' && action === 'refresh';
  const recovering = command === 'recover';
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
    settingUp ||
    opening ||
    recovering ||
    diagnosing ||
    upping ||
    restarting ||
    starting ||
    installingSkill;

  if ((input.forwarded.length && !forwarding) || (!action && !standalone && !listingActions)) {
    return complete(fail('arguments_invalid'));
  }

  // Each P5 flag belongs to exactly one command; elsewhere it is malformed input.
  if (
    ((input['delete-data'] || input['discard-source']) && !removing) ||
    (input['reallocate-ports'] && !refreshing) ||
    ((input.resume || input.rollback) && !recovering)
  ) {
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

  // `ace up` requires -w/--workspace; it is a standalone command that may
  // auto-register, auto-setup, and/or create+start a workspace.
  if (upping) {
    operationName = 'CLI.Up';

    // `ace up [service ...]`: positional operands after the command are services to start.
    // Extract them regardless of whether `-w` is present — the workspace flag selects the
    // target workspace, not the services to start.  When there is no action (plain `ace up`
    // with no services) the positional array stays empty so that the workspace's saved
    // selectedServices are used instead.
    const positional = action === undefined ? [] : [action, ...operands];

    const result = await runUp({
      input: { ...input, services: [...input.services, ...positional] },
      cwd,
      environment: {},
      stateDirectory,
      trace,
      runner,
      signal,
    });

    if (result.success) {
      projectId = result.data.projectId;
      installationId = result.data.installationId;
      workspaceName = result.data.workspaceName;

      // Always return the UpResult metadata, even when stack fails.
      // The operation is considered successful if registration/creation succeeded;
      // stack failures are captured in the metadata but don't invalidate the result.
      return complete(
        succeed({
          registered: result.data.registered,
          setupCompleted: result.data.setupCompleted,
          created: result.data.created,
          workspaceName: result.data.workspaceName,
          installationId: result.data.installationId,
          projectId: result.data.projectId,
          stackResult: result.data.stackResult,
        }),
      );
    }

    // CORRECTION 2: Propagate failures to top-level with nonzero exit.
    // Never return success:true with a nested failure.
    projectId = null;
    installationId = null;
    workspaceName = null;

    return complete(result);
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

    const result = await runDoctor({ input, cwd, environment: {}, state, trace, runner, signal });

    workspaceName = result.success ? result.data.workspace : null;

    return complete(result);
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
  // Removal and recovery name their target explicitly and may act on a workspace the
  // registry no longer resolves, so they select only the installation.
  const explicitTarget = creating || removing || recovering;

  if (explicitTarget) {
    workspaceSelection = 'default';
  } else if (command === 'workspace' && (action === 'path' || refreshing)) {
    [workspaceSelection] = operands;
  }

  const selected = await resolveContext({
    state,
    cwd,
    environment: {},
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
    workspaceId: explicitTarget ? null : (workspace?.id ?? null),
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

  if (removing) {
    operationName = 'Workspaces.Remove';
    workspaceName = operands[0] ?? null;

    return complete(
      await removeWorkspace({ input, installation, state, trace: selectedTrace, runner, signal }),
    );
  }

  if (recovering) {
    operationName = 'Workspaces.Recover';
    workspaceName = input.workspace ?? null;

    return complete(
      await runRecover({
        input,
        installation,
        state,
        trace: selectedTrace,
        runner,
        signal,
        resume: input.resume === true,
        rollback: input.rollback === true,
        allowDestructive: input['allow-destructive'] === true,
      }),
    );
  }

  if (refreshing) {
    operationName = 'Workspaces.Refresh';

    return complete(
      await runRefresh({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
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

  // Reads the manifest only: no Docker call, no state write.
  if (listingActions) {
    operationName = 'Tasks.List';

    const actions = Object.entries(project.manifest.tasks)
      .map(([name, { mode, effect, interactive }]) => ({ name, mode, effect, interactive }))
      .sort((left, right) => (left.name < right.name ? -1 : 1));

    return complete(succeed(actions));
  }

  if (runningTask) {
    operationName = 'Tasks.Run';

    return complete(
      await runTask({
        input,
        task: action,
        project,
        workspace,
        state,
        trace: selectedTrace,
        runner,
        signal,
        installationId: installation.id,
      }),
    );
  }

  if (executing) {
    operationName = 'Tasks.Exec';

    return complete(
      await runExec({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
    );
  }

  if (command === 'stack' && Object.hasOwn(stackOperations, action)) {
    operationName = stackOperations[action];

    return complete(
      await runStack({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
    );
  }

  if (opening) {
    operationName = 'Stacks.Open';

    return complete(
      await runOpen({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
    );
  }

  // `ace restart [service ...] [-w <workspace>] [--json]`
  if (restarting) {
    operationName = 'Stacks.Restart';

    return complete(
      await runRestart({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
    );
  }

  // `ace start [service ...] [-w <workspace>]` — foreground, attached.
  if (starting) {
    operationName = 'Stacks.Start';

    return complete(
      await runStart({ input, project, workspace, state, trace: selectedTrace, runner, signal }),
    );
  }

  return complete(fail('command_unavailable'));
}
