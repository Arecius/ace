import { fail, Rejection, succeed } from '@/core/operation.ts';
import { failureOf } from '@/cli/attempt.ts';
import { createProcessRunner, type ProcessRunner } from '@/infrastructure/process.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import type { Notice } from '@/core/notice.ts';
import denoConfig from '../../deno.json' with { type: 'json' };
import { commandProblem, parseArguments } from './arguments.ts';
import { type CallOptions, createCall, type Handler, type Outcome } from './commands/call.ts';
import { deployCommand, helpCommand, opsCommand } from './commands/deploys.ts';
import { doctorCommand, skillCommand } from './commands/misc.ts';
import { planCommand } from './commands/plan.ts';
import { composeCommand, imagesCommand, stackCommand } from './commands/stacks.ts';
import { slotsCommand, taskCommand } from './commands/tasks.ts';
import { volumeCommand } from './commands/volumes.ts';
import { workspaceCommand } from './commands/workspaces.ts';
import { renderDeployHistory } from './human.ts';
import { foregroundOnTerminal } from './ops.ts';
import { type Envelope, exitCode, renderEnvelope } from './output.ts';
import { createPresenter, formatProgress } from './present.ts';
import { stackOperations } from './stacks.ts';
import { createStyle, plainStyle, type Style } from './style.ts';
import { renderNotice } from './notices.ts';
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
    schemaVersion: 2,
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
      await runWithTrace(trace, () =>
        dispatch({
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
          hold: () => working.hold(),
          notice: (notice: Notice) => {
            if (!input.json) {
              stderr(`${renderNotice(notice)}\n`);
            }
          },
          holdsTerminal,
          inputIsTerminal,
        }),
      ),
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
  if (
    !envelope.result.success &&
    envelope.result.errors.some(({ id }) => id === 'arguments_invalid')
  ) {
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

const knownCommands = new Set([...usages.map((usage) => usage.split(' ')[0]), 'help']);

const handlers: Record<string, Handler> = {
  deploy: deployCommand,
  deploys: deployCommand,
  ops: opsCommand,
  help: helpCommand,
  compose: composeCommand,
  up: stackCommand,
  stop: stackCommand,
  down: stackCommand,
  status: stackCommand,
  logs: stackCommand,
  open: stackCommand,
  restart: stackCommand,
  start: stackCommand,
  run: taskCommand,
  exec: taskCommand,
  skill: skillCommand,
  slots: slotsCommand,
  volume: volumeCommand,
  images: imagesCommand,
  doctor: doctorCommand,
  workspace: workspaceCommand,
  plan: planCommand,
};

// Refuses a command line that does not fit, then hands it to the command it names.
async function dispatch(options: CallOptions): Promise<Outcome> {
  const call = createCall(options);

  const problem = commandProblem(options.input, {
    known: knownCommands,
    stack: Object.keys(stackOperations),
  });

  if (problem !== null) {
    return call.refuse(problem);
  }

  if (!Object.hasOwn(handlers, call.command)) {
    return call.refuse(`Unknown command ${call.command}.`);
  }

  return handlers[call.command](call);
}
