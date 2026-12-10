import type { Trace } from '@/core/trace.ts';
import { createGit } from '@/git/lib/client.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';

// What Git prints for each request, in order; `--version` is answered on its own and not counted.
// The handle runs nothing, and `requests` holds the arguments of every Git command it ran.
export function fakeGit(...outcomes: Partial<ProcessOutcome>[]) {
  const requests: string[][] = [];
  const cwds: string[] = [];
  const calls: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    run(request: ProcessRequest) {
      requests.push(request.argv);
      cwds.push(request.cwd);
      calls.push(request);

      const given = request.argv[0] === '--version' ? { stdout: 'git version 2.45.0\n' } : null;

      return Promise.resolve({
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout: '',
        stderr: '',
        truncated: false,
        ...(given ?? outcomes.shift() ?? {}),
      });
    },
  };

  return {
    git: createGit({ runner, signal: new AbortController().signal }),
    requests,
    cwds,
    calls,
  };
}

export const refused = { exitCode: 128, stderr: 'fatal: not a git repository' };

// A trace that keeps each log line as `<operation> <event>`.
export function tracing() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ operation, event }) => {
      events.push(`${operation} ${event}`);
    },
  };

  return { trace, events };
}
