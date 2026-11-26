import { attempt, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import { createDoctor, type DoctorOutput } from '@/diagnostics/operations/doctor.ts';
import type { Probe } from '@/stacks/operations/resolve-ports.ts';

// `ace doctor [--json]`: reads the current directory's project, when there is one.
export async function runDoctor({
  cwd,
  trace,
  runner,
  signal,
  probe,
  now,
}: {
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
  now: () => Date;
}): Promise<OperationResult<DoctorOutput>> {
  const docker = createDocker({ runner, signal });

  const checked = await attempt(trace, () =>
    createDoctor({
      docker,
      inspection: createDockerInspection({ docker, signal }),
      compose: createCompose({ runner, signal, trace }),
      runner,
      signal,
      probe,
      now,
      trace,
    }).execute({ directory: cwd }),
  );

  if (!checked.success || !('composeExitCode' in checked.data)) {
    return checked;
  }

  // The exit code of a Compose that refused goes in the report, as that of any child does.
  const { composeExitCode, ...found } = checked.data;
  const { report } = trace;

  report.childExitCode = composeExitCode;

  return succeed(found);
}
