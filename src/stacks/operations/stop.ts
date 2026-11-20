import { fail, toolFailure, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type StopInput = {
  context: DerivedContext;
  services: string[];
};

type StopOutput = { services: string[] };

export function createStop({ compose, trace }: { compose: Compose; trace: Trace }) {
  const { report } = trace;

  return operation<StopInput, StopOutput>('Stacks.Stop', trace, async (input) => {
    const { context, services } = input;
    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    const declared = Object.keys(prepared.data.model.services);

    if (services.some((service) => !declared.includes(service))) {
      return fail('service_unknown');
    }

    const stopped = await compose.command({
      invocation: prepared.data,
      argv: ['stop', ...services],
      steps: true,
    });

    if (!stopped.success) {
      return stopped;
    }

    if (!processSucceeded(stopped.data)) {
      report.childExitCode = stopped.data.exitCode;

      return toolFailure('docker compose', 'compose_failed', stopped.data);
    }

    return succeed({ services: services.length ? services : declared });
  });
}
