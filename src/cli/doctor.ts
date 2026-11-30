import { type OperationResult, succeed } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import { Doctor, type DoctorOutput } from '@/diagnostics/operations/doctor.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';

type DoctorCommand = {
  cwd: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  probe?: Probe;
};

// `ace doctor [--json]`: reads the current directory's project, when there is one.
export async function runDoctor(options: DoctorCommand): Promise<OperationResult<DoctorOutput>> {
  const { cwd, trace, runner, signal, probe } = options;
  const docker = createDocker({ runner, signal });

  const checked = await attempt(trace, () =>
    Doctor.execute({
      docker,
      inspection: createDockerInspection({ docker, signal }),
      compose: createCompose({ runner, signal }),
      runner,
      signal,
      probe,
      directory: cwd,
    }),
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
