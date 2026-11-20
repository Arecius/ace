import { fail, succeed, toolFailure } from '@/core/operation.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type RestartInput = {
  context: DerivedContext;
  services: string[];
};

type RestartOutput = { services: string[] };

export function createRestart({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation<RestartInput, RestartOutput>('Stacks.Restart', trace, async (input) => {
    const { context, services } = input;
    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    const declared = Object.keys(prepared.data.model.services);

    if (services.length && services.some((service) => !declared.includes(service))) {
      return fail('service_unknown');
    }

    // Single `docker compose restart [services]` command — no stop/rm/up recreation.
    const restarted = await compose.command({
      invocation: prepared.data,
      argv: ['restart', ...services],
      steps: true,
    });

    if (!restarted.success) {
      return restarted;
    }

    if (!processSucceeded(restarted.data)) {
      return toolFailure('docker compose', 'compose_failed', restarted.data);
    }

    return succeed({ services: services.length ? services : declared });
  });
}
