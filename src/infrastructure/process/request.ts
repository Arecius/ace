import type { OutputSource } from '@/infrastructure/process/output.ts';

export type ProcessRequest = {
  executable: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: 'closed' | 'inherit' | Uint8Array;
  output: 'capture' | 'stream' | 'inherit';
  // null means no deadline: the child runs until it exits or the signal cancels it.
  timeoutMs: number | null;
  signal: AbortSignal;
  // Starts the child as the leader of its own process group, for a program on the host that may
  // start others. Ending the child ends the group, and output held open by a process it left
  // running does not hold up the result.
  group?: boolean;
  // For a `group` child or a `foregroundStart` shell: when the program does not succeed, whatever
  // it left running in its group is ended too.
  endGroup?: boolean;
  // The child is the shell of `foregroundStart`, in Ace's own session. Ending it ends its job.
  foreground?: boolean;
  // Put before every line of a `stream` request's output, to tell apart children that run at once.
  linePrefix?: string;
  // A bounded opportunity to observe work already submitted before ending this child.
  beforeInterrupt?: (exited: Promise<unknown>) => Promise<void>;
  // How many bytes of each captured source are kept; past it only the end is kept and the outcome
  // is marked truncated. Reads whose output is parsed raise it, so a busy host still reads whole.
  captureBytes?: number;
  // Called only when Ace actually starts ending a live child.
  onInterrupt?: () => void;
  // Observes captured output without sending it to the user-facing stream.
  onOutput?: (bytes: Uint8Array, source: OutputSource) => void;
  // Observers have no work to finish after TERM; ordinary children retain five seconds.
  terminationGraceMs?: number;
  // A closed-stdin observer must also end when this process dies without running its handlers.
  parentBound?: boolean;
};

// Ordinary captured output keeps its last 64 KiB: enough for an error, bounded for a chatty child.
export const DefaultCaptureBytes = 65536;

// Docker reads that Ace parses (lists, inspections) are kept whole up to this size. A host with
// thousands of images prints a few hundred KiB; past this the read fails as unreadable.
export const DockerReadCaptureBytes = 64 * 1024 * 1024;

export type ProcessOutcome = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export interface ProcessRunner {
  run(request: ProcessRequest): Promise<ProcessOutcome>;
}

export function processSucceeded(outcome: ProcessOutcome): boolean {
  return outcome.exitCode === 0 && !outcome.signal && !outcome.cancelled && !outcome.timedOut;
}

// A word as a POSIX shell reads it: as it is when it is safe, quoted when it is not.
export function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function hostEnvironment(): Record<string, string> {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'TMPDIR',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'SSH_AUTH_SOCK',
  ];

  return Object.fromEntries(
    allowed.flatMap((key) => {
      const value = Deno.env.get(key);

      return value === undefined ? [] : [[key, value]];
    }),
  );
}

export function resolveStdin(stdin: ProcessRequest['stdin']): 'inherit' | 'null' | 'piped' {
  if (stdin === 'inherit') {
    return 'inherit';
  }

  return stdin === 'closed' ? 'null' : 'piped';
}
