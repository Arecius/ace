import {
  attempt,
  fail,
  failureOf,
  type OperationResult,
  Rejection,
  succeed,
} from '@/core/operation.ts';
import { createProcessRunner, type ProcessRunner } from '@/infrastructure/process.ts';
import { type DerivedContext } from '@/stacks/operations/derive.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createPlan } from '@/stacks/operations/plan.ts';
import { createPlan as createTaskPlan } from '@/tasks/operations/plan.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createPlanSetup } from '@/projects/operations/plan-setup.ts';
import { createDeployHelp, createOpsHelp } from '@/deploys/operations/ops/help.ts';
import { createList as createOpsList } from '@/deploys/operations/ops/list.ts';
import { createComposeCommand } from '@/stacks/operations/compose-command.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import { createSlots } from '@/slots/operations/list.ts';
import { createImagesPrune } from '@/stacks/operations/images-prune.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import { createSelect } from '@/projects/operations/select.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';
import denoConfig from '../../deno.json' with { type: 'json' };
import {
  createWorkspace,
  listWorkspaces,
  pruneWorkspaces,
  removeWorkspace,
  workspacePath,
} from './workspaces.ts';
import {
  deriveContext,
  runOpen,
  runRestart,
  runStack,
  runStart,
  stackArgumentsValid,
  stackOperations,
} from './stacks.ts';
import { runUp } from './up.ts';
import { listDeploys, planDeploy, runDeploy } from './deploys.ts';
import { foregroundOnTerminal, planOps, runOps } from './ops.ts';
import { runExec, runTask } from './tasks.ts';
import { runDoctor } from './doctor.ts';
import { runSkillInstall } from './skill.ts';
import { type Arguments, parseArguments } from './arguments.ts';
import { refuseArguments } from './refusal.ts';
import { createQuestion } from './question.ts';
import { importVolumes } from './volumes.ts';
import { renderDeployHistory } from './human.ts';
import { type Envelope, exitCode, renderEnvelope } from './output.ts';
import { createPresenter, formatProgress } from './present.ts';
import { createStyle, plainStyle, type Style } from './style.ts';
import { createWorking, idleWorking } from './working.ts';

type RunOptions = {
  args: string[];
  cwd: string;
  environment: Record<string, never>;
  stdout: (output: string) => void;
  stderr: (output: string) => void;
  // Whether each stream goes to a terminal that wants colour (cli.ts checks NO_COLOR).
  color?: { stdout: boolean; stderr: boolean };
  runner?: ProcessRunner;
  signal?: AbortSignal;
  // Aborted by a second signal, which gives up the push a cancelled deploy still makes.
  abandon?: AbortSignal;
  // Host port probe; tests inject one so port choice does not depend on the machine.
  probe?: Probe;
  // The start time of a deploy names its tag; tests inject a clock so two never share a second.
  now?: () => Date;
  cleanupTimeoutMs?: number;
  // Whether Ace is the terminal's foreground job, so an ops task can take its place.
  holdsTerminal?: () => Promise<boolean>;
  // Whether Ace's input is a terminal: exec passes input that is not one (a pipe, a file) through.
  inputIsTerminal?: () => boolean;
  // Set when standard error is a terminal: a line there says what Ace is doing once nothing has
  // been printed for `afterMs`, redrawn every `everyMs`.
  working?: { afterMs: number; everyMs: number };
};

function stdinIsTerminal(): boolean {
  try {
    return Deno.stdin.isTerminal();
  } catch {
    return false;
  }
}

// Grouped by what people reach for; each entry is [usage after `ace `, what it does].
const helpSections: Array<[string, Array<[string, string]>]> = [
  [
    'Stack',
    [
      [
        'up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]',
        'Clone what is missing, seed volumes, start, run startup tasks',
      ],
      ['open [endpoint] [--print]', 'Open an endpoint in the browser, or print its URL'],
      ['restart [service ...]', 'Restart containers'],
      ['start [service ...]', 'Start in the foreground (no --json)'],
      ['stop [service ...]', 'Stop containers'],
      [
        'down [--volumes] [--force] [--rmi local]',
        'Remove containers and networks; -v, --volumes deletes the volumes too, --force stops live tasks',
      ],
      ['status', 'Show the state of each service (also: ps)'],
      ['logs [service] [--tail <count>] [--follow]', 'Show logs'],
    ],
  ],
  [
    'Tasks',
    [
      ['run [task] [-- args...]', 'List the tasks, or run one'],
      ['exec <service> command [args...]', 'Run a command in a running service'],
      [
        'compose <command> [args...]',
        "Run any docker compose command on this workspace's stack, with Ace's variables (shell variables don't reach Compose; use ace up --set)",
      ],
      ['slots', "Show the machine's CPUs that heavy tasks hold, and which runs hold them"],
      [
        'images prune [--dry-run] [--legacy]',
        "Remove this project's built images that no container uses",
      ],
      [
        'volume import --from <project> [--map old=new] [--move] [--dry-run] [-f]',
        "Copy the volumes of a stack that ran before Ace into this workspace's",
      ],
    ],
  ],
  [
    'Deploys',
    [
      [
        'deploy <environment> <version|branch> [-- args...]',
        "Run the project's deploy script for that published commit",
      ],
      ['deploys [environment]', 'List what was deployed, then run its status script'],
    ],
  ],
  [
    'Ops',
    [
      [
        'ops [environment] [task] [-- args...]',
        "List an environment's tasks, or run one of the project's own scripts",
      ],
    ],
  ],
  [
    'Workspaces',
    [
      [
        'workspace create <name> [--branch repo:branch]',
        'Create a named workspace, do not start it',
      ],
      ['workspace list', 'List the workspaces and the state of their stacks (also: ls)'],
      ['workspace path <name>', "Print a workspace's folder (no --json)"],
      [
        'workspace remove <name> [--delete-data] [--discard-source] [--yes]',
        'Remove a named workspace (also: rm, with -v for --delete-data and -f for --yes)',
      ],
      [
        'workspace prune [--volumes] [-a] [-f]',
        "Remove this project's stacks whose folder is gone; --volumes deletes leftover volumes too",
      ],
    ],
  ],
  [
    'Preview',
    [
      ['plan up [service ...]', 'Show what ace up would clone, copy and start, with the ports'],
      ['plan task <task>', 'Show what a task would run'],
      [
        'plan deploy <environment> <version|branch> [-- args...]',
        'Show what ace deploy would do, as of the last fetch',
      ],
      ['plan ops <environment> <task> [-- args...]', 'Show what ace ops would run'],
    ],
  ],
  [
    'Tools',
    [
      ['doctor', 'Report tools, workspaces, orphan stacks and bad markers'],
      ['skill install', 'Install the Ace skill for Claude Code and Codex'],
      ['help deploy <environment>', "Print the help in the environment's script headers"],
      ['help ops <environment> <task>', "Print the help in the task's script header"],
    ],
  ],
];

const helpOptions: Array<[string, string]> = [
  ['-w, --workspace <name>', 'Use a named workspace instead of the default one'],
  ['--json, --format json', 'Print one JSON envelope instead of readable output'],
  ['--raw', 'Show logs and tool output exactly as written'],
  ['--shards <count>', 'With run, how many shards a parallel task runs'],
  ['--no-wait', "With run, start now even when the machine's slots are taken"],
  ['--build', 'With up, build images even when an identical build exists'],
  ['--variant <name>', 'With up, run or exec, use a variant from ace.yaml; it sticks to the stack'],
  ['--set NAME=value', 'With up, run or exec, set a Compose variable; it sticks to the stack'],
  ['--quiet', 'With --json, do not print progress events on stderr'],
  ['-h, --help', 'Show this help'],
  ['--version', 'Print the Ace version'],
];

function renderHelp(style: Style): string {
  // Usages longer than the column go on their own line, with the description below them.
  const column = 44;

  const entry = (usage: string, text: string) =>
    usage.length <= column - 5
      ? `  ${style.action(usage)}${' '.repeat(column - 2 - usage.length)}${text}`
      : `  ${style.action(usage)}\n${' '.repeat(column)}${text}`;

  return [
    style.bold('Ace — isolated Docker Compose workspaces'),
    '',
    `Usage: ${style.action('ace <command> [options]')}`,
    ...helpSections.flatMap(([title, commands]) => [
      '',
      style.bold(`${title}:`),
      ...commands.map(([usage, text]) => entry(usage, text)),
    ]),
    '',
    style.bold('Options:'),
    ...helpOptions.map(([usage, text]) => entry(usage, text)),
    '',
    'Ace finds the project from the current folder (the nearest ace.yaml).',
  ].join('\n');
}

// `ace help deploy <environment>` and `ace help ops <environment> <task>` read a project.
// Commands with several actions show a usage only for an action that exists.
const usages = helpSections.flatMap(([, entries]) => entries.map(([usage]) => usage));

function usageOf([command, action]: string[]): string | null {
  const named = usages.filter((usage) => usage.split(' ')[0] === command);
  const exact = named.find((usage) => usage.split(' ')[1] === action);
  const usage = exact ?? (named.length === 1 ? named[0] : undefined);

  return usage ? `ace ${usage}` : null;
}

// As `docker compose up` on a running stack: nothing to do is a success. The operation still
// refuses, so nothing is set up or started; only the command's answer changes.
function alreadyUpIsSuccess(result: OperationResult<unknown>): OperationResult<unknown> {
  const [error] = result.errors;

  if (result.success || result.errors.length !== 1 || !error.startsWith('stack_already_running:')) {
    return result;
  }

  const [, workspace, services] = error.split(':');

  return succeed({ alreadyRunning: true, workspace, services: services.split(',') });
}

// What a command needs first, when it was given nothing after its name.
const missingFirst: Record<string, string> = {
  deploy: 'The environment to deploy to is missing.',
  exec: 'The service to run the command in is missing.',
  workspace: 'The workspace action is missing: use create, list, path, remove or prune.',
  plan: 'What to plan is missing: use up, task, deploy or ops.',
  skill: 'The skill action is missing: use install.',
  volume: 'The volume action is missing: use import.',
};

// Commands whose output belongs to a program of the project.
const programOutputCommands = new Set(['run', 'exec', 'logs', 'start', 'ops', 'deploy', 'compose']);

function readsScriptHelp([command, kind, ...operands]: string[]): boolean {
  return (
    command === 'help' &&
    ((kind === 'deploy' && operands.length === 1) || (kind === 'ops' && operands.length === 2))
  );
}

export async function runCli({
  args,
  cwd,
  stdout: writeStdout,
  stderr: writeStderr,
  color = { stdout: false, stderr: false },
  runner: givenRunner,
  signal = new AbortController().signal,
  abandon = new AbortController().signal,
  probe,
  now = () => new Date(),
  cleanupTimeoutMs,
  holdsTerminal = foregroundOnTerminal,
  inputIsTerminal = stdinIsTerminal,
  working: workingLine,
}: RunOptions): Promise<number> {
  let working = idleWorking;

  // Everything Ace writes passes here, so the working line is gone before it lands.
  const stdout = (text: string) => {
    working.wrote(text);
    writeStdout(text);
  };

  const stderr = (text: string) => {
    working.wrote(text);
    writeStderr(text);
  };

  const parsed = parseArguments(args);

  // Before parsing, as a refused command line is shown in the same form.
  const jsonWanted =
    args.includes('--json') ||
    args.includes('--format=json') ||
    args.some((word, index) => word === '--format' && args[index + 1] === 'json');

  const style = createStyle(color.stdout && !jsonWanted);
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
    envelope.result = fail(...parsed.errors);
    envelope.report.arguments = { problem: parsed.problem, usage: usageOf(parsed.command) };
    stdout(renderEnvelope(envelope, jsonWanted, style));

    return exitCode(parsed);
  }

  const input = parsed.data;

  if (input.version && input.command.length === 0) {
    const { version } = denoConfig;

    stdout(
      input.json
        ? renderEnvelope({ ...envelope, result: succeed({ version }) }, true)
        : `ace ${version}\n`,
    );

    return 0;
  }

  const generalHelp = input.command[0] === 'help' && !readsScriptHelp(input.command);

  if (input.help || input.command.length === 0 || generalHelp) {
    const help = renderHelp(input.json ? plainStyle : style);

    stdout(
      input.json ? renderEnvelope({ ...envelope, result: succeed({ help }) }, true) : `${help}\n`,
    );

    return 0;
  }

  const stderrStyle = createStyle(color.stderr);
  const stepsShown = new Set<string>();

  if (workingLine && !input.json) {
    working = createWorking({
      write: writeStderr,
      now: () => performance.now(),
      afterMs: workingLine.afterMs,
      style: createStyle(color.stderr),
    });
  }

  // Once a program of the project writes, the output is its own and Ace's line stays away.
  const ownOutput = programOutputCommands.has(input.command[0]);

  const programWrites = (write: (text: string) => void) => (text: string) => {
    if (ownOutput && text) {
      working.stop();
    }

    write(text);
  };

  // Logs and a foreground start are shown as log lines; other tool output passes through.
  const spawning =
    givenRunner ??
    createProcessRunner({
      sink: createPresenter({
        json: input.json,
        // A deploy or ops script's output is its own: nothing tidies it.
        raw: input.raw || input.command[0] === 'deploy' || input.command[0] === 'ops',
        logs: input.command[0] === 'logs' || input.command[0] === 'start',
        styles: { stdout: createStyle(color.stdout), stderr: createStyle(color.stderr) },
        stdout: programWrites(stdout),
        stderr: programWrites(stderr),
      }),
    });

  // A program given the terminal, or Ace's input, writes and asks there itself.
  const runner: ProcessRunner = {
    run: async (request) => {
      if (request.output !== 'inherit' && request.stdin !== 'inherit') {
        return spawning.run(request);
      }

      const release = working.hold();

      try {
        return await spawning.run(request);
      } finally {
        release();
      }
    },
  };

  const trace: Trace = {
    invocationId,
    projectId: null,
    workspaceId: null,
    report: envelope.report,
    // Trace events are for programs reading --json; a person sees the result and the output of
    // the tools Ace runs.
    emit: (event) => {
      if (input.json && !input.quiet) {
        stderr(`${JSON.stringify(event)}\n`);
      }

      if (event.event === 'started') {
        working.step(String(event.operation));
      }

      // A step Compose reports while a stack command runs, shortened as in a task's output.
      if (event.event === 'compose_step' && !input.json) {
        const { line } = event.context as { line: string };
        const step = input.raw ? line : formatProgress(line, stderrStyle);

        // Compose writes some of its lines twice.
        if (step !== null && !stepsShown.has(step)) {
          stepsShown.add(step);
          stderr(`${step}\n`);
        }
      }
    },
  };

  const ticking = workingLine ? setInterval(working.tick, workingLine.everyMs) : undefined;

  try {
    const showHistory = (history: Parameters<typeof renderDeployHistory>[0]) => {
      if (!input.json) {
        stdout(`${renderDeployHistory(history, style).join('\n')}\n`);
      }
    };

    const warn = (warning: string) => stderr(`Warning: ${warning}\n`);
    const ask = (question: string) => stderr(question);

    Object.assign(
      envelope,
      await dispatch({
        input,
        cwd,
        trace,
        runner,
        signal,
        abandon,
        probe,
        now,
        cleanupTimeoutMs,
        showHistory,
        warn,
        ask,
        notice: (line: string) => {
          if (!input.json) {
            stderr(`${line}\n`);
          }
        },
        holdsTerminal,
        inputIsTerminal,
      }),
    );
  } catch (error) {
    const permissionDenied =
      error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied;

    if (error instanceof Rejection) {
      // A rejection no layer below answered for: it is the result of the command.
      Object.assign(envelope.report, error.fields);
      envelope.result = failureOf(error);
    } else if (error instanceof DOMException && error.name === 'AbortError') {
      envelope.result = fail('operation_cancelled');
    } else {
      envelope.result = fail(permissionDenied ? 'permission_required' : 'internal_error');
    }
  } finally {
    clearInterval(ticking);
    working.stop();
  }

  // Every refused command line, wherever it was refused, shows how the command goes.
  if (!envelope.result.success && envelope.result.errors.includes('arguments_invalid')) {
    const { problem } = (envelope.report.arguments ?? {}) as { problem?: string };

    envelope.report.arguments = {
      problem: problem ?? 'These arguments do not fit the command.',
      usage: usageOf(input.command),
    };
  }

  const printsPath = input.command[0] === 'workspace' && input.command[1] === 'path';
  const printsURL = input.command[0] === 'open' && input.print;

  if (printsPath && envelope.result.success && !input.json) {
    stdout(`${envelope.result.data}\n`);
  } else if (printsURL && envelope.result.success && !input.json) {
    stdout(`${(envelope.result.data as { url: string }).url}\n`);
  } else {
    stdout(renderEnvelope(envelope, input.json, style));
  }

  return exitCode(envelope.result);
}

type DispatchOptions = {
  input: Arguments;
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  abandon: AbortSignal;
  probe?: Probe;
  now: () => Date;
  cleanupTimeoutMs?: number;
  showHistory: (history: Parameters<typeof renderDeployHistory>[0]) => void;
  warn: (warning: string) => void;
  ask: (question: string) => void;
  // A line of what Ace is doing, for a person; --json carries the same in its result.
  notice: (line: string) => void;
  holdsTerminal: () => Promise<boolean>;
  inputIsTerminal: () => boolean;
};

async function dispatch({
  input,
  cwd,
  trace,
  runner,
  signal,
  abandon,
  probe,
  now,
  cleanupTimeoutMs,
  showHistory,
  warn,
  ask,
  notice,
  holdsTerminal,
  inputIsTerminal,
}: DispatchOptions): Promise<Pick<Envelope, 'operation' | 'result' | 'projectId' | 'workspace'>> {
  const question = createQuestion({ input, inputIsTerminal, ask, runner, signal });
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

  function refuse(problem: string) {
    return complete(refuseArguments(trace, problem));
  }

  const knownCommands = new Set([...usages.map((usage) => usage.split(' ')[0]), 'help']);

  const planningTask = command === 'plan' && action === 'task';
  const planningUp = command === 'plan' && action === 'up';
  const planningDeploy = command === 'plan' && action === 'deploy';
  const planningOps = command === 'plan' && action === 'ops';
  const deploying = command === 'deploy';
  const listingDeploys = command === 'deploys';
  const opsing = command === 'ops';
  const helping = command === 'help';
  const runningTask = command === 'run' && action !== undefined;
  const listingActions = command === 'run' && action === undefined;
  const executing = command === 'exec';
  const composing = command === 'compose';
  const creating = command === 'workspace' && action === 'create';
  const opening = command === 'open';
  // `ace stop`, `down`, `status` and `logs`: the stack commands, each a top-level command.
  const stacking = Object.hasOwn(stackOperations, command);
  const readingLogs = command === 'logs';
  const removing = command === 'workspace' && action === 'remove';
  const diagnosing = command === 'doctor';
  const upping = command === 'up';
  const restarting = command === 'restart';
  const starting = command === 'start';
  const installingSkill = command === 'skill' && action === 'install';
  const listingSlots = command === 'slots';
  const pruningImages = command === 'images' && action === 'prune';
  const importingVolumes = command === 'volume' && action === 'import';

  const creationOptions =
    input.root ||
    input.services.length ||
    Object.keys(input.branches).length ||
    input.profiles.length;

  if (creationOptions && !creating && !upping) {
    const [given] = [
      input.root && '--root',
      input.services.length && '--services',
      Object.keys(input.branches).length && '--branch',
      input.profiles.length && '--profile',
    ].filter(Boolean);

    return refuse(`${given} does not go with ${command}.`);
  }

  const forwarding =
    planningTask ||
    planningDeploy ||
    planningOps ||
    runningTask ||
    executing ||
    composing ||
    deploying ||
    (opsing && operands.length === 1);

  const standalone =
    composing ||
    stacking ||
    opening ||
    diagnosing ||
    upping ||
    restarting ||
    starting ||
    installingSkill ||
    listingSlots ||
    listingDeploys ||
    opsing;

  if (!knownCommands.has(command) || command === 'project') {
    return refuse(`Unknown command ${command}.`);
  }

  if (input.forwarded.length && !forwarding) {
    return refuse(`${command} takes no arguments after --.`);
  }

  if (!action && !standalone && !listingActions) {
    return refuse(missingFirst[command] ?? `${command} needs more arguments.`);
  }

  // Only these workspace actions exist.
  const workspaceActions = ['create', 'list', 'path', 'remove', 'prune'];
  const pruning = command === 'workspace' && action === 'prune';

  if (command === 'images' && !pruningImages) {
    return refuse(`Unknown images action ${action}: use prune.`);
  }

  if (command === 'volume' && !importingVolumes) {
    return refuse(`Unknown volume action ${action}: use import.`);
  }

  if (importingVolumes && operands.length) {
    return refuse(`Unexpected argument ${operands[0]}.`);
  }

  if ((input.from || Object.keys(input.volumeMap).length || input.move) && !importingVolumes) {
    return refuse('--from, --map and --move only go with volume import.');
  }

  if (pruningImages && operands.length) {
    return refuse(`Unexpected argument ${operands[0]}.`);
  }

  if (command === 'workspace' && !workspaceActions.includes(action)) {
    return refuse(`Unknown workspace action ${action}: use create, list, path, remove or prune.`);
  }

  if (input.version) {
    return refuse('--version goes alone: ace --version.');
  }

  if (input.detach && !upping) {
    return refuse('--detach only goes with up, which always runs detached.');
  }

  if (input.rmi && command !== 'down') {
    return refuse('--rmi only goes with down.');
  }

  if (input.legacy && !pruningImages) {
    return refuse('--legacy only goes with images prune.');
  }

  if (input['dry-run'] && !pruningImages && !importingVolumes) {
    return refuse('--dry-run only goes with images prune and volume import.');
  }

  if (input.force && !upping && command !== 'down' && !pruning && !removing && !importingVolumes) {
    return refuse(
      '--force only goes with up, down, workspace remove, workspace prune and volume import.',
    );
  }

  if (input.seedStrategy && !upping) {
    return refuse('--seed-strategy only goes with up.');
  }

  if (input.all && !pruning) {
    return refuse('--all only goes with workspace prune.');
  }

  if (input.volumes && command !== 'down' && !pruning && !removing) {
    return refuse('--volumes only goes with down, workspace remove and workspace prune.');
  }

  // The removal flags belong to `workspace remove` alone.
  if ((input['delete-data'] || input['discard-source']) && !removing) {
    const flag = input['delete-data'] ? '--delete-data' : '--discard-source';

    return refuse(`${flag} only goes with workspace remove.`);
  }

  if (composing && !input.forwarded.length) {
    return refuse('The Compose command is missing, for example: ace compose ps.');
  }

  // A global option there (-p, -f, --project-directory) would point Compose at another stack.
  if (composing && input.forwarded[0].startsWith('-')) {
    return refuse(
      "Compose's own options before the command (such as -p or -f) cannot be given: Ace sets them for this workspace.",
    );
  }

  if (composing && input.json) {
    return refuse("ace compose prints Compose's own output: drop --json.");
  }

  if (executing && operands.length !== 0) {
    return refuse(`Unexpected argument ${operands[0]}: the command goes after --.`);
  }

  if (executing && !input.forwarded.length) {
    return refuse('The command to run is missing after --.');
  }

  if (input.print && !opening) {
    return refuse('--print only goes with open.');
  }

  if ((input.follow || input.tail !== undefined) && !readingLogs) {
    return refuse(`${input.follow ? '--follow' : '--tail'} only goes with logs.`);
  }

  if (input.shards !== undefined && !runningTask) {
    return refuse('--shards only goes with run <task>.');
  }

  if (input['no-wait'] && !runningTask) {
    return refuse('--no-wait only goes with run <task>.');
  }

  if (input.build && command !== 'up') {
    return refuse('--build only goes with up.');
  }

  const variantFlag = input.variant !== undefined ? '--variant' : '--set';

  if (
    (input.variant !== undefined || Object.keys(input.sets).length) &&
    !['up', 'run', 'exec'].includes(command) &&
    !planningUp &&
    !planningTask
  ) {
    return refuse(`${variantFlag} only goes with up, run, exec or plan.`);
  }

  if ((diagnosing || listingSlots) && action !== undefined) {
    return refuse(`Unexpected argument ${action}.`);
  }

  if (command === 'plan' && !planningUp && !planningTask && !planningDeploy && !planningOps) {
    return refuse(`Unknown plan ${action}: use up, task, deploy or ops.`);
  }

  // The skill roots belong to the user, not to a project or workspace.
  if (command === 'skill' && !installingSkill) {
    return refuse(`Unknown skill action ${action}: use install.`);
  }

  if (command === 'skill' && operands.length !== 0) {
    return refuse(`Unexpected argument ${operands[0]}.`);
  }

  if (command === 'skill' && input.workspace) {
    return refuse('skill install takes no -w: the skill is installed for you, not a workspace.');
  }

  // A deploy is of the project's checkout, whichever workspace it is run from.
  if (planningDeploy || deploying || listingDeploys) {
    const [environment, ref, ...rest] = planningDeploy ? operands : input.command.slice(1);

    if (input.workspace) {
      return refuse(`${command} always uses the project's own checkout: drop -w.`);
    }

    const extra = listingDeploys ? [ref, ...rest].filter(Boolean) : rest;

    if (extra.length) {
      return refuse(`Unexpected argument ${extra[0]}.`);
    }

    if (!listingDeploys && !environment) {
      return refuse(missingFirst.deploy);
    }

    if (!listingDeploys && !ref) {
      return refuse('The version or branch to deploy is missing.');
    }

    operationName = {
      plan: 'Deploys.Plan',
      deploy: 'Deploys.Run',
      deploys: 'Deploys.List',
    }[command] as string;

    const selected = await attempt(trace, () =>
      createSelect({ trace }).execute({
        directory: cwd,
        workspace: 'default',
      }),
    );

    if (!selected.success) {
      return complete(selected);
    }

    projectId = selected.data.manifest.project.id;
    workspaceName = selected.data.workspaceName;

    const deployCommand = {
      context: selected.data,
      trace: { ...trace, projectId },
      runner,
      signal,
    };

    if (listingDeploys) {
      return complete(
        await listDeploys({ ...deployCommand, environment, show: showHistory, warn }),
      );
    }

    const target = { ...deployCommand, environment, ref, forwarded: input.forwarded };

    return complete(
      await (deploying ? runDeploy({ ...target, abandon, now, notice }) : planDeploy(target)),
    );
  }

  // Ops run from the project's checkout, whichever workspace they are started in, and read what a
  // run would read.
  if (planningOps || opsing) {
    const [environment, task, ...rest] = planningOps ? operands : input.command.slice(1);

    if (input.workspace) {
      return refuse(`${command} always uses the project's own checkout: drop -w.`);
    }

    if (rest.length) {
      return refuse(`Unexpected argument ${rest[0]}.`);
    }

    if (planningOps && !task) {
      return refuse('The task to plan is missing.');
    }

    if (planningOps) {
      operationName = 'Ops.Plan';
    } else {
      operationName = task ? 'Ops.Run' : 'Ops.List';
    }

    const selected = await attempt(trace, () =>
      createSelect({ trace }).execute({
        directory: cwd,
        workspace: 'default',
      }),
    );

    if (!selected.success) {
      return complete(selected);
    }

    projectId = selected.data.manifest.project.id;
    workspaceName = selected.data.workspaceName;

    const context = selected.data;
    const opsTrace = { ...trace, projectId };

    if (!task) {
      return complete(
        await attempt(opsTrace, () =>
          createOpsList({ trace: opsTrace }).execute({ context, environment }),
        ),
      );
    }

    const target = { input, context, trace: opsTrace, environment, task };

    return complete(
      await (planningOps
        ? planOps({ ...target, inputIsTerminal })
        : runOps({ ...target, runner, signal, ask, holdsTerminal, inputIsTerminal })),
    );
  }

  // `ace help` reads the checkout the command is run in, which needs nothing but the files.
  if (helping) {
    const [environment, task] = operands;

    operationName = task ? 'Ops.Help' : 'Deploys.Help';

    const selected = await attempt(trace, () =>
      createSelect({ trace }).execute({
        directory: cwd,
        workspace: input.workspace,
      }),
    );

    if (!selected.success) {
      return complete(selected);
    }

    projectId = selected.data.manifest.project.id;
    workspaceName = selected.data.workspaceName;

    const helpInput = { context: selected.data, environment };
    const helpTrace = { ...trace, projectId };

    return complete(
      await (task
        ? attempt(helpTrace, () =>
            createOpsHelp({ trace: helpTrace }).execute({ ...helpInput, task }),
          )
        : attempt(helpTrace, () => createDeployHelp({ trace: helpTrace }).execute(helpInput))),
    );
  }

  if (composing) {
    operationName = 'Stacks.Compose';

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    projectId = derived.data.manifest.project.id;
    workspaceName = derived.data.workspaceName;

    return complete(
      await attempt(trace, () =>
        createComposeCommand({
          compose: createCompose({ runner, signal, trace }),
          trace,
        }).execute({ context: derived.data, argv: input.forwarded }),
      ),
    );
  }

  // The stack commands run on a context derived from the directory.
  if (upping || stacking || opening || restarting || starting) {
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

    const onContext = (derived: DerivedContext) => {
      projectId = derived.manifest.project.id;
      workspaceName = derived.workspaceName;
    };

    if (upping) {
      operationName = 'CLI.Up';

      // `ace up [service ...]`: operands after the command are services to start.
      const positional = action === undefined ? [] : [action, ...operands];

      const started = await runUp({
        input: { ...input, services: [...input.services, ...positional] },
        cwd,
        trace,
        runner,
        signal,
        probe,
        onContext,
        notice,
        question,
      });

      return complete(alreadyUpIsSuccess(started));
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
      operationName = stackOperations[command];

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

  // Tasks and their plans also run on the derived context.
  const planningTaskNow = planningTask && operands.length === 1;

  if (planningTaskNow || runningTask || executing || listingActions) {
    const onSelected = (selected: { manifest: Manifest; workspaceName: string }) => {
      projectId = selected.manifest.project.id;
      workspaceName = selected.workspaceName;
    };

    // Reading the manifest needs no Docker: listing actions only selects the workspace.
    if (listingActions) {
      operationName = 'Tasks.List';

      const selected = await attempt(trace, () =>
        createSelect({ trace }).execute({
          directory: cwd,
          workspace: input.workspace,
        }),
      );

      if (!selected.success) {
        return complete(selected);
      }

      onSelected(selected.data);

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
        await attempt(taskCommand.trace, () =>
          createTaskPlan({
            compose: createCompose({ runner, signal, trace }),
            trace: taskCommand.trace,
          }).execute({ context, task: operands[0], forwarded: input.forwarded }),
        ),
      );
    }

    if (executing) {
      operationName = 'Tasks.Exec';

      return complete(
        await runExec({ ...taskCommand, input: taskCommand.input }, { inputIsTerminal }),
      );
    }

    operationName = 'Tasks.Run';

    return complete(
      await runTask({ ...taskCommand, task: action as string, abandon, notice, cleanupTimeoutMs }),
    );
  }

  if (installingSkill) {
    operationName = 'Skills.Install';

    return complete(
      await runSkillInstall({
        home: Deno.env.get('HOME'),
        codexHome: Deno.env.get('CODEX_HOME'),
      }),
    );
  }

  // The pool belongs to the user, not to a project or workspace.
  if (listingSlots) {
    operationName = 'Slots.List';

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

  // The images belong to the project; every workspace of it shares them.
  if (importingVolumes) {
    operationName = 'Volumes.Import';

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    projectId = derived.data.manifest.project.id;
    workspaceName = derived.data.workspaceName;

    return complete(
      await importVolumes({ input, context: derived.data, trace, runner, signal, question }),
    );
  }

  if (pruningImages) {
    operationName = 'Images.Prune';

    if (input.workspace) {
      return refuse(
        'images prune takes no -w: the images are shared by every workspace of the project.',
      );
    }

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    projectId = derived.data.manifest.project.id;

    return complete(
      await attempt(trace, () =>
        createImagesPrune({ docker: createDocker({ runner, signal }), trace }).execute({
          projectId: derived.data.manifest.project.id,
          composeProject: derived.data.composeProject,
          legacy: input.legacy,
          dryRun: input['dry-run'],
        }),
      ),
    );
  }

  if (diagnosing) {
    operationName = 'Diagnostics.Doctor';

    return complete(await runDoctor({ cwd, trace, runner, signal, probe }));
  }

  if (command === 'workspace') {
    const workspaceCommand = { input, cwd, trace, runner, signal, question };
    operationName = `Workspaces.${action[0].toUpperCase()}${action.slice(1)}`;

    if (creating) {
      workspaceName = operands[0] ?? null;

      return complete(await createWorkspace(workspaceCommand));
    }

    if (pruning) {
      return complete(
        operands.length
          ? refuse(`Unexpected argument ${operands[0]}.`).result
          : await pruneWorkspaces(workspaceCommand),
      );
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
      operands.length
        ? refuse(`Unexpected argument ${operands[0]}.`).result
        : await listWorkspaces(workspaceCommand),
    );
  }

  if (planningUp) {
    operationName = 'Stacks.Plan';

    const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

    if (!derived.success) {
      return complete(derived);
    }

    projectId = derived.data.manifest.project.id;
    workspaceName = derived.data.workspaceName;

    const planned = await attempt(trace, () =>
      createPlan({
        compose: createCompose({ runner, signal, trace }),
        trace,
      }).execute({ context: derived.data, services: operands }),
    );

    if (!planned.success) {
      return complete(planned);
    }

    // What `ace up` would clone and copy before Compose reads the files.
    const setup = await attempt(trace, () =>
      createPlanSetup({ trace }).execute({
        project: derived.data.project,
      }),
    );

    return complete(setup.success ? succeed({ ...planned.data, setup: setup.data }) : setup);
  }

  return refuse(`Unknown command ${command}.`);
}
