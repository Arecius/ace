import { resolve } from '@std/path';
import { MaxStderrLength, Rejection, type RejectionError } from '@/core/operation.ts';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { scriptCommand } from '@/infrastructure/scriptCommand.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

export type Definition = Manifest['deploy'][string];

// The shell replaces itself with the target, which keeps the script's own shebang. The run grants
// are compiled in, so a project's script could never be listed in them.
export function shellStart([target, ...rest]: string[]): string[] {
  return ['-c', 'exec "$0" "$@"', target, ...rest];
}

// A program started from the primary checkout as it is now, in a group of its own: a status script
// or an ops task. There is no worktree and no clean-tree check.
export function checkoutRun(input: {
  context: ResolveOutput;
  environment: string;
  folder: string;
  command: string[];
  // The host's environment, which the program inherits under `values`.
  host: Record<string, string>;
  // From the environment files, and never shown.
  values: Record<string, string>;
  variables?: Record<string, string>;
  stdin: ProcessRequest['stdin'];
  timeoutMs: number;
  signal: AbortSignal;
  start?: (target: string[]) => string[];
}): ProcessRequest {
  const {
    context,
    environment,
    folder,
    command,
    host,
    values,
    variables = {},
    stdin,
    timeoutMs,
    signal,
    start = shellStart,
  } = input;

  return {
    executable: '/bin/sh',
    argv: start(command),
    cwd: folder,
    env: {
      ...host,
      ...values,
      ACE_DEPLOY_ENV: environment,
      ACE_PROJECT_ROOT: context.projectRoot,
      ...variables,
    },
    stdin,
    output: 'stream',
    timeoutMs,
    signal,
    group: true,
  };
}

export function sourceFolder(
  { manifest, project }: ResolveOutput,
  definition?: Definition,
): string {
  return definition?.repository
    ? resolve(project.root, manifest.repositories[definition.repository].path)
    : project.directory;
}

// A refusal that carries words of its own, cut where a tool's are.
export function refusalWith(error: string, words: string): Rejection {
  return new Rejection([error], {
    details: {
      stderr: words.slice(0, MaxStderrLength),
      exitCode: null,
      truncated: words.length > MaxStderrLength,
    },
  });
}

export function commandOf(
  definition: { argv?: string[]; script?: string },
  forwarded: string[],
): string[] {
  const command =
    definition.script === undefined
      ? (definition.argv as string[])
      : [scriptCommand(definition.script)];

  return [...command, ...forwarded];
}

// A failure to read origin under the caller's identifier. Git says nothing at a deadline, so the
// rejection says what happened in its place.
export function originRejection(refusal: Rejection, error: string): Rejection {
  return refusal.errors[0].id === 'operation_timeout'
    ? refusalWith(error, 'Origin did not answer within the deadline.')
    : new Rejection([error], { details: refusal.details });
}

// What a check records: its name and what it found; the refusal says more than the identifier.
export type Recorder = (
  name: string,
  error: string | RejectionError | null,
  refusal?: Rejection,
) => void;
