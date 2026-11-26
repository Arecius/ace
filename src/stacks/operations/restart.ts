import { operation, reject, rejectTool } from '@/core/operation.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type RestartInput = {
  compose: Compose;
  context: DerivedContext;
  services: string[];
};

/**
 * Stacks.Restart: restarts the containers of the named services, or of all, without recreating
 * them.
 *
 * @returns The services restarted.
 * @error `service_unknown`: a named service is not in the Compose model.
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 */
export const Restart = operation({
  name: 'Stacks.Restart',
  validate,

  async process({ compose, services }: RestartInput, { invocation, declared }) {
    // Single `docker compose restart [services]` command — no stop/rm/up recreation.
    const restarted = await compose.command({
      invocation,
      argv: ['restart', ...services],
      steps: true,
    });

    if (!processSucceeded(restarted)) {
      return rejectTool('docker compose', 'compose_failed', restarted, {
        childExitCode: restarted.exitCode,
      });
    }

    return { services: services.length ? services : declared };
  },
});

async function validate({ compose, context, services }: RestartInput) {
  const invocation = await compose.prepare({ context });
  const declared = Object.keys(invocation.model.services);

  if (services.some((service) => !declared.includes(service))) {
    return reject('service_unknown');
  }

  return { invocation, declared };
}
