import { attempt, type OperationResult } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createDoctor, type DoctorOutput } from '@/diagnostics/operations/doctor.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';

// `ace doctor [--json]`: reads the current directory's project, when there is one.
export function runDoctor({
  cwd,
  trace,
  runner,
  signal,
  probe,
}: {
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
}): Promise<OperationResult<DoctorOutput>> {
  const docker = createDocker({ runner, signal });

  return attempt(trace, () =>
    createDoctor({
      docker,
      inspection: createDockerInspection({ docker, signal }),
      compose: createCompose({ runner, signal, trace }),
      runner,
      signal,
      probe,
      trace,
    }).execute({ directory: cwd }),
  );
}
