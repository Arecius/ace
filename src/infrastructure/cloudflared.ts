import { Rejection } from '@/core/operation.ts';
import { join } from '@std/path';
import {
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRunner,
} from '@/infrastructure/process/request.ts';

// The cloudflared the user installed and logged in with: Ace asks it for the tunnels of the
// account, and runs none with it.
export type Cloudflared = {
  // The outcome of one cloudflared command, or null when cloudflared is not installed.
  command(argv: string[]): Promise<ProcessOutcome | null>;
  // Whether `cloudflared tunnel login` left its certificate on this machine.
  loggedIn(): Promise<boolean>;
};

// The variable cloudflared reads the path of the login's certificate from.
const certificateVariable = 'TUNNEL_ORIGIN_CERT';
// A call to the Cloudflare API: creating a tunnel or a DNS record.
const commandTimeoutMs = 30000;

type CloudflaredOptions = {
  runner: ProcessRunner;
  signal: AbortSignal;
  env?: Record<string, string | undefined>;
};

export function createCloudflared(options: CloudflaredOptions): Cloudflared {
  return {
    command: (argv) => command(options, argv),
    loggedIn: () => loggedIn(options),
  };
}

function certificate({ env = Deno.env.toObject() }: CloudflaredOptions): string | null {
  const home = env.HOME;

  return env[certificateVariable] || (home ? join(home, '.cloudflared', 'cert.pem') : null);
}

async function loggedIn(options: CloudflaredOptions): Promise<boolean> {
  const path = certificate(options);

  if (!path) {
    return false;
  }

  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }

    return false;
  }
}

async function command(
  options: CloudflaredOptions,
  argv: string[],
): Promise<ProcessOutcome | null> {
  const { runner, signal } = options;
  const path = certificate(options);

  try {
    return await runner.run({
      executable: 'cloudflared',
      argv,
      cwd: '/',
      env: { ...hostEnvironment(), ...(path ? { [certificateVariable]: path } : {}) },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: commandTimeoutMs,
      signal,
    });
  } catch (error) {
    // The runner could not start it: it is not on the PATH.
    if (error instanceof Rejection && error.errors[0].id === 'process_unavailable') {
      return null;
    }

    throw error;
  }
}
