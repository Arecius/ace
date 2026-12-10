import { fail, Rejection, succeed } from '@/core/operation.ts';
import { failureOf } from '@/cli/attempt.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { foregroundOnTerminal } from '@/infrastructure/process/terminal.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import type { Notice } from '@/core/notice.ts';
import denoConfig from '../../deno.json' with { type: 'json' };
import {
  type Arguments,
  type ArgumentsRefusal,
  commandProblem,
  parseArguments,
} from './arguments.ts';
import { type CallOptions, createCall, type Handler, type Outcome } from './commands/call.ts';
import { deployCommand, helpCommand, opsCommand } from './commands/deploys.ts';
import { initCommand } from './commands/init.ts';
import { doctorCommand, skillCommand } from './commands/misc.ts';
import { planCommand } from './commands/plan.ts';
import { proxyCommand } from './commands/proxy.ts';
import { debugCommand } from './commands/debug.ts';
import { shareCommand } from './commands/share.ts';
import { composeCommand, imagesCommand, stackCommand } from './commands/stacks.ts';
import { slotsCommand, taskCommand } from './commands/tasks.ts';
import { volumeCommand } from './commands/volumes.ts';
import { workspaceCommand } from './commands/workspaces.ts';
import { repairWorkspaceLinks } from './workspaces.ts';
import { renderDeployHistory } from './human.ts';
import { type Envelope, exitCode, renderEnvelope } from './output.ts';
import { createPresenter, formatProgress } from './present.ts';
import { stackOperations } from './stacks.ts';
import { createStyle, plainStyle, type Style } from './style.ts';
import { renderNotice } from './notices.ts';
import { createWorking, idleWorking, type Working } from './working.ts';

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
  // Whether Ace's output is a terminal: init asks nothing into a pipe.
  outputIsTerminal?: () => boolean;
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

function stdoutIsTerminal(): boolean {
  try {
    return Deno.stdout.isTerminal();
  } catch {
    return false;
  }
}

// Grouped by what people reach for; each entry is [usage after `ace `, what it does].
const helpSections: Array<[string, Array<[string, string]>]> = [
  [
    'Setup',
    [
      [
        'init [--seed all|none|<volume>,...]',
        'Write ace.yaml from the Compose file in this folder, and say what to change in it',
      ],
    ],
  ],
  [
    'Stack',
    [
      [
        'up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]',
        'Clone what is missing, seed volumes, start, run startup tasks',
      ],
      ['open [endpoint] [--print]', 'Open an endpoint in the browser, or print its URL'],
      [
        'share [endpoint ...] [--all] [--provider cloudflare|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop]',
        'Publish endpoints on the internet through a tunnel, or stop publishing them',
      ],
      [
        'debug [service] [--index <n>]',
        "List how services are debugged, or attach to a service's terminal for its breakpoints",
      ],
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
      [
        'plan init [--seed all|none|<volume>,...]',
        'Show the ace.yaml ace init would write and the Compose edits, write nothing',
      ],
    ],
  ],
  [
    'Proxy',
    [
      ['proxy status', 'Show the shared local proxy state and active domain routes'],
      ['proxy up', 'Start or reload the shared local proxy from running stacks'],
      [
        'proxy down [--volumes]',
        'Stop the shared local proxy; --volumes deletes its local CA volume too',
      ],
      [
        'proxy trust [--print]',
        'Trust the local proxy root CA in the system store, or print its path and command',
      ],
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

// Usages longer than the column go on their own line, with the description below them.
const helpColumn = 44;

function helpEntry(style: Style, usage: string, text: string): string {
  return usage.length <= helpColumn - 5
    ? `  ${style.action(usage)}${' '.repeat(helpColumn - 2 - usage.length)}${text}`
    : `  ${style.action(usage)}\n${' '.repeat(helpColumn)}${text}`;
}

function renderHelp(style: Style): string {
  return [
    style.bold('Ace — isolated Docker Compose workspaces'),
    '',
    `Usage: ${style.action('ace <command> [options]')}`,
    ...helpSections.flatMap(([title, commands]) => [
      '',
      style.bold(`${title}:`),
      ...commands.map(([usage, text]) => helpEntry(style, usage, text)),
    ]),
    '',
    style.bold('Options:'),
    ...helpOptions.map(([usage, text]) => helpEntry(style, usage, text)),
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

type Write = (text: string) => void;

// Where Ace writes. Everything passes through here, so the working line is gone before it lands.
type Terminal = { working: Working; stdout: Write; stderr: Write };

// What a command line is answered with, before it is known to parse.
type Surroundings = {
  options: RunOptions;
  color: { stdout: boolean; stderr: boolean };
  envelope: Envelope;
  // Standard output is plain when --json asks for it; standard error follows the terminal alone.
  style: Style;
  stderrStyle: Style;
  terminal: Terminal;
};

// One command line being answered.
type Session = Surroundings & { input: Arguments };

function currentDate(): Date {
  return new Date();
}

function writeThrough(terminal: Terminal, write: Write, text: string): void {
  terminal.working.wrote(text);
  write(text);
}

function createTerminal(writeStdout: Write, writeStderr: Write): Terminal {
  const terminal: Terminal = {
    working: idleWorking,
    stdout: (text) => writeThrough(terminal, writeStdout, text),
    stderr: (text) => writeThrough(terminal, writeStderr, text),
  };

  return terminal;
}

// Before parsing, as a refused command line is shown in the same form.
function wantsJson(args: string[]): boolean {
  return (
    args.includes('--json') ||
    args.includes('--format=json') ||
    args.some((word, index) => word === '--format' && args[index + 1] === 'json')
  );
}

// A command line that does not parse: the arguments and how the command goes.
function refuseCommandLine(surroundings: Surroundings, parsed: ArgumentsRefusal): number {
  const { options, envelope, style, terminal } = surroundings;

  envelope.result = fail(...parsed.errors);
  envelope.report.arguments = { problem: parsed.problem, usage: usageOf(parsed.command) };
  terminal.stdout(renderEnvelope(envelope, wantsJson(options.args), style));

  return exitCode(parsed);
}

// `--version` and the help: answered before anything is read. Null when the command goes on.
function answerInformation(session: Session): number | null {
  const { input, envelope, style, terminal } = session;

  if (input.version && input.command.length === 0) {
    const { version } = denoConfig;

    terminal.stdout(
      input.json
        ? renderEnvelope({ ...envelope, result: succeed({ version }) }, true)
        : `ace ${version}\n`,
    );

    return 0;
  }

  const generalHelp = input.command[0] === 'help' && !readsScriptHelp(input.command);

  if (!input.help && input.command.length > 0 && !generalHelp) {
    return null;
  }

  const help = renderHelp(input.json ? plainStyle : style);

  terminal.stdout(
    input.json ? renderEnvelope({ ...envelope, result: succeed({ help }) }, true) : `${help}\n`,
  );

  return 0;
}

// Once a program of the project writes, the output is its own and Ace's line stays away.
function writeProgramOutput(session: Session, write: Write, text: string): void {
  if (programOutputCommands.has(session.input.command[0]) && text) {
    session.terminal.working.stop();
  }

  write(text);
}

// Logs and a foreground start are shown as log lines; other tool output passes through.
function createSpawning(session: Session): ProcessRunner {
  const { options, color, input, terminal } = session;

  if (options.runner) {
    return options.runner;
  }

  return createProcessRunner({
    sink: createPresenter({
      json: input.json,
      // A deploy or ops script's output is its own: nothing tidies it.
      raw: input.raw || input.command[0] === 'deploy' || input.command[0] === 'ops',
      logs: input.command[0] === 'logs' || input.command[0] === 'start',
      styles: { stdout: createStyle(color.stdout), stderr: createStyle(color.stderr) },
      stdout: (text) => writeProgramOutput(session, terminal.stdout, text),
      stderr: (text) => writeProgramOutput(session, terminal.stderr, text),
    }),
  });
}

// A program given the terminal, or Ace's input, writes and asks there itself.
async function runHoldingTerminal(
  session: Session,
  spawning: ProcessRunner,
  request: ProcessRequest,
): Promise<ProcessOutcome> {
  if (request.output !== 'inherit' && request.stdin !== 'inherit') {
    return spawning.run(request);
  }

  const release = session.terminal.working.hold();

  try {
    return await spawning.run(request);
  } finally {
    release();
  }
}

function createRunner(session: Session): ProcessRunner {
  const spawning = createSpawning(session);

  return { run: (request) => runHoldingTerminal(session, spawning, request) };
}

// Trace events are for programs reading --json; a person sees the result and the output of the
// tools Ace runs.
function showTraceEvent(
  session: Session,
  stepsShown: Set<string>,
  event: Record<string, unknown>,
): void {
  const { input, stderrStyle, terminal } = session;

  if (input.json && !input.quiet) {
    terminal.stderr(`${JSON.stringify(event)}\n`);
  }

  if (event.event === 'started') {
    terminal.working.step(String(event.operation));
  }

  if (event.event === 'notice') {
    showNotice(session, event.context as Notice);
  }

  // A step Compose reports while a stack command runs, shortened as in a task's output.
  if (event.event === 'compose_step' && !input.json) {
    const { line } = event.context as { line: string };
    const step = input.raw ? line : formatProgress(line, stderrStyle);

    // Compose writes some of its lines twice.
    if (step !== null && !stepsShown.has(step)) {
      stepsShown.add(step);
      terminal.stderr(`${step}\n`);
    }
  }
}

function createTrace(session: Session): Trace {
  const stepsShown = new Set<string>();

  return {
    invocationId: session.envelope.invocationId,
    projectId: null,
    workspaceId: null,
    report: session.envelope.report,
    emit: (event) => showTraceEvent(session, stepsShown, event),
  };
}

function showHistory(session: Session, history: Parameters<typeof renderDeployHistory>[0]): void {
  if (!session.input.json) {
    session.terminal.stdout(`${renderDeployHistory(history, session.style).join('\n')}\n`);
  }
}

function showNotice(session: Session, notice: Notice): void {
  if (!session.input.json) {
    session.terminal.stderr(`${renderNotice(notice)}\n`);
  }
}

function callOptions(session: Session, runner: ProcessRunner, trace: Trace): CallOptions {
  const { options, input, terminal } = session;

  return {
    input,
    cwd: options.cwd,
    trace,
    runner,
    signal: options.signal ?? new AbortController().signal,
    abandon: options.abandon ?? new AbortController().signal,
    probe: options.probe,
    now: options.now ?? currentDate,
    cleanupTimeoutMs: options.cleanupTimeoutMs,
    showHistory: (history) => showHistory(session, history),
    warn: (warning) => terminal.stderr(`Warning: ${warning}\n`),
    ask: (question) => terminal.stderr(question),
    hold: () => terminal.working.hold(),
    notice: (notice: Notice) => showNotice(session, notice),
    holdsTerminal: options.holdsTerminal ?? foregroundOnTerminal,
    inputIsTerminal: options.inputIsTerminal ?? stdinIsTerminal,
    outputIsTerminal: options.outputIsTerminal ?? stdoutIsTerminal,
  };
}

// What a failure nobody below answered for says in the envelope.
function recordFailure(envelope: Envelope, error: unknown): void {
  const permissionDenied =
    error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied;

  if (error instanceof Rejection) {
    // A rejection no layer below answered for: it is the result of the command.
    Object.assign(envelope.report, error.fields);
    Object.assign(envelope, { result: failureOf(error) });
  } else if (error instanceof DOMException && error.name === 'AbortError') {
    Object.assign(envelope, { result: fail('operation_cancelled') });
  } else {
    const id = permissionDenied ? 'permission_required' : 'internal_error';

    Object.assign(envelope, { result: fail(id) });
  }
}

// Runs the command under the working line and fills the envelope with what it answered.
async function executeCommand(session: Session): Promise<void> {
  const { options, input, envelope, stderrStyle, terminal } = session;
  const { working: workingLine } = options;

  if (workingLine && !input.json) {
    terminal.working = createWorking({
      write: options.stderr,
      now: () => performance.now(),
      afterMs: workingLine.afterMs,
      style: stderrStyle,
    });
  }

  const runner = createRunner(session);
  const trace = createTrace(session);
  const ticking = workingLine ? setInterval(terminal.working.tick, workingLine.everyMs) : undefined;

  try {
    const outcome = await runWithTrace(trace, () => dispatch(callOptions(session, runner, trace)));

    Object.assign(envelope, outcome);
  } catch (error) {
    recordFailure(envelope, error);
  } finally {
    clearInterval(ticking);
    terminal.working.stop();
  }
}

// Every refused command line, wherever it was refused, shows how the command goes.
function addUsageToRefusal(envelope: Envelope, input: Arguments): void {
  if (
    envelope.result.success ||
    !envelope.result.errors.some(({ id }) => id === 'arguments_invalid')
  ) {
    return;
  }

  const { problem } = (envelope.report.arguments ?? {}) as { problem?: string };

  Object.assign(envelope.report, {
    arguments: {
      problem: problem ?? 'These arguments do not fit the command.',
      usage: usageOf(input.command),
    },
  });
}

// The text the command ends with: a path or a URL on its own, or the envelope as a person reads it.
function finalText(session: Session): string {
  const { input, envelope, style } = session;
  const printsPath = input.command[0] === 'workspace' && input.command[1] === 'path';
  const printsURL = input.command[0] === 'open' && input.print;

  if (printsPath && envelope.result.success && !input.json) {
    return `${envelope.result.data}\n`;
  }

  if (printsURL && envelope.result.success && !input.json) {
    return `${(envelope.result.data as { url: string }).url}\n`;
  }

  return renderEnvelope(envelope, input.json, style);
}

function createEnvelope(): Envelope {
  return {
    schemaVersion: 2,
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspace: null,
    operation: 'CLI.Parse',
    result: fail('arguments_invalid'),
    report: {},
  };
}

export async function runCli(options: RunOptions): Promise<number> {
  const { args, color = { stdout: false, stderr: false } } = options;
  const parsed = parseArguments(args);
  const terminal = createTerminal(options.stdout, options.stderr);

  const surroundings: Surroundings = {
    options,
    color,
    envelope: createEnvelope(),
    style: createStyle(color.stdout && !wantsJson(args)),
    stderrStyle: createStyle(color.stderr),
    terminal,
  };

  if (!parsed.success) {
    return refuseCommandLine(surroundings, parsed);
  }

  const session: Session = { ...surroundings, input: parsed.data };
  const answered = answerInformation(session);

  if (answered !== null) {
    return answered;
  }

  await executeCommand(session);
  addUsageToRefusal(session.envelope, session.input);
  terminal.stdout(finalText(session));

  return exitCode(session.envelope.result);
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
  proxy: proxyCommand,
  share: shareCommand,
  debug: (call) => debugCommand(call),
  init: initCommand,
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

  const workspace = workspaceWorkedOn(call);

  if (workspace) {
    const { cwd, trace, runner, signal } = options;
    const { notice } = call;
    const repaired = await repairWorkspaceLinks({ cwd, trace, runner, signal, workspace, notice });

    if (!repaired.success) {
      return call.complete(repaired);
    }
  }

  return handlers[call.command](call);
}

// The named workspace the command works on, when its command line names one.
function workspaceWorkedOn(call: ReturnType<typeof createCall>): string | undefined {
  const removed = call.command === 'workspace' && call.action === 'remove';
  const name = removed ? call.operands[0] : call.input.workspace;

  return name === 'default' ? undefined : name;
}
