import type { NoticeSink } from '@/core/notice.ts';
import { type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import type { Trace } from '@/core/trace.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { Select } from '@/projects/operations/select.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';
import type { Arguments } from '../arguments.ts';
import type { renderDeployHistory } from '../human.ts';
import type { Envelope } from '../output.ts';
import { createQuestion, type Question } from '../question.ts';
import { refuseArguments } from '../refusal.ts';
import { deriveContext } from '../stacks.ts';

// What a command gives back: its result and how the envelope names it.
export type Outcome = Pick<Envelope, 'operation' | 'result' | 'projectId' | 'workspace'>;

export type CallOptions = {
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
  // Keeps the working line off the terminal until the returned function is called.
  hold: () => () => void;
  // A line of what Ace is doing, for a person; --json carries the same in its result.
  notice: NoticeSink;
  holdsTerminal: () => Promise<boolean>;
  inputIsTerminal: () => boolean;
  outputIsTerminal: () => boolean;
};

// One command line being answered: what was typed, what the commands share, and how the envelope
// will name the operation, the project and the workspace.
export type Call = CallOptions & {
  command: string;
  action: string;
  operands: string[];
  question: Question;
  // Names the operation in the envelope, from here on.
  performs: (operation: string) => void;
  // Names the project in the envelope, and the workspace unless told otherwise.
  names: (
    selected: { manifest: Manifest; workspaceName: string },
    namesWorkspace?: boolean,
  ) => void;
  namesWorkspace: (name: string | null) => void;
  // The workspace of the directory or the one asked for, read from the files alone.
  select: (workspace: string | undefined) => Promise<OperationResult<ResolveOutput>>;
  // The context the command works on, derived from the directory, ace.yaml, Git and Docker.
  derive: (options?: { namesWorkspace?: boolean }) => Promise<OperationResult<DerivedContext>>;
  complete: (result: OperationResult<unknown>) => Outcome;
  refuse: (problem: string) => Outcome;
};

export type Handler = (call: Call) => Outcome | Promise<Outcome>;

// What the envelope will say, filled in as the command goes.
type Naming = { operation: string; projectId: string | null; workspace: string | null };

type Selected = { manifest: Manifest; workspaceName: string };

function complete(naming: Naming, result: OperationResult<unknown>): Outcome {
  const { operation, projectId, workspace } = naming;

  return { operation, result, projectId, workspace };
}

function renameOperation(naming: Naming, operation: string): void {
  Object.assign(naming, { operation });
}

function renameWorkspace(naming: Naming, workspace: string | null): void {
  Object.assign(naming, { workspace });
}

function nameProject(naming: Naming, selected: Selected, namesWorkspace = true): void {
  Object.assign(naming, { projectId: selected.manifest.project.id });

  if (namesWorkspace) {
    Object.assign(naming, { workspace: selected.workspaceName });
  }
}

async function selectWorkspace(
  naming: Naming,
  options: CallOptions,
  asked: string | undefined,
): Promise<OperationResult<ResolveOutput>> {
  const { cwd, trace } = options;

  const selected = await attempt(trace, () => Select.execute({ directory: cwd, workspace: asked }));

  if (selected.success) {
    nameProject(naming, selected.data);
  }

  return selected;
}

async function deriveWorkspace(
  naming: Naming,
  options: CallOptions,
  namesWorkspace: boolean,
): Promise<OperationResult<DerivedContext>> {
  const { input, cwd, trace, runner, signal, probe } = options;

  const derived = await deriveContext({ input, cwd, trace, runner, signal, probe });

  if (derived.success) {
    nameProject(naming, derived.data, namesWorkspace);
  }

  return derived;
}

export function createCall(options: CallOptions): Call {
  const { input, trace, runner, signal, ask, hold, inputIsTerminal } = options;
  const [command, action, ...operands] = input.command;
  const naming: Naming = { operation: 'CLI.Execute', projectId: null, workspace: null };

  return {
    ...options,
    command,
    action,
    operands,
    question: createQuestion({ input, inputIsTerminal, ask, hold, runner, signal }),
    complete: (result) => complete(naming, result),
    names: (selected, namesWorkspace) => nameProject(naming, selected, namesWorkspace),
    refuse: (problem) => complete(naming, refuseArguments(trace, problem)),
    select: (asked) => selectWorkspace(naming, options, asked),
    derive: ({ namesWorkspace = true } = {}) => deriveWorkspace(naming, options, namesWorkspace),

    performs: (operation) => renameOperation(naming, operation),
    namesWorkspace: (name) => renameWorkspace(naming, name),
  };
}
