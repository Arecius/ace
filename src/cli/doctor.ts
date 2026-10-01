import type { OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { ProcessProbe, State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { resolveContext } from '@/projects/resolve.ts';
import { createDoctor, type DoctorOutput } from '@/diagnostics/operations/doctor.ts';
import { probePort } from '@/workspaces/identity.ts';
import type { Arguments } from './arguments.ts';

type DoctorCommand = {
  input: Arguments;
  cwd: string;
  environment: Record<string, never>;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  available?: (port: number, protocol: 'tcp' | 'udp') => Promise<boolean>;
  processProbe?: ProcessProbe;
};

// Lock-owner liveness through the same runner, mirroring state.ts: only 'absent' proves death.
function createRunnerProbe(runner: ProcessRunner, signal: AbortSignal): ProcessProbe {
  return async (pid, processStart) => {
    const result = await runner.run({
      executable: 'ps',
      argv: ['-o', 'lstart=', '-p', String(pid)],
      cwd: '/',
      env: { LC_ALL: 'C' },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 10000,
      signal,
    });

    if (!result.success) {
      return 'unknown';
    }

    const started = result.data.stdout.trim();

    if (processSucceeded(result.data) && started) {
      return processStart !== null && started !== processStart ? 'absent' : 'alive';
    }

    return result.data.exitCode === 1 && !started ? 'absent' : 'unknown';
  };
}

// `ace doctor [--json]`. It resolves its own context from the given cwd so it can still
// report versions when no project resolves.
export async function runDoctor({
  input,
  cwd,
  state,
  trace,
  runner,
  signal,
  available = probePort,
  processProbe = createRunnerProbe(runner, signal),
}: DoctorCommand): Promise<OperationResult<DoctorOutput>> {
  const selected = await resolveContext({
    state,
    cwd,
    workspaceSelection: input.workspace,
  });

  const docker = createDocker({ runner, signal });

  return createDoctor({
    state,
    compose: createCompose({ runner, signal, stateDirectory: state.directory, trace }),
    docker,
    inspection: createDockerInspection({ docker, signal }),
    runner,
    trace,
    signal,
    available,
    processProbe,
  }).execute({
    installation: selected.success ? selected.data.installation : null,
    project: selected.success ? selected.data.project : null,
    workspace: selected.success ? selected.data.workspace : null,
    resolution: selected.success ? [] : selected.errors,
    cwd,
  });
}
