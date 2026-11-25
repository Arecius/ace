import { operation, reject, rejectTool, unwrap } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type StopInput = {
  context: DerivedContext;
  // The services to stop; none means all.
  services: string[];
};

/**
 * Stacks.Stop: stops the containers of the named services, or of all, and keeps them.
 *
 * @returns The services stopped.
 * @error `service_unknown`: a named service is not in the Compose model.
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 */
export function createStop({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation({
    name: 'Stacks.Stop',
    trace,
    validate,

    async process({ services }: StopInput, { invocation, declared }) {
      const stopped = unwrap(
        await compose.command({ invocation, argv: ['stop', ...services], steps: true }),
      );

      if (!processSucceeded(stopped)) {
        return rejectTool('docker compose', 'compose_failed', stopped, {
          childExitCode: stopped.exitCode,
        });
      }

      return { services: services.length ? services : declared };
    },
  });

  async function validate({ context, services }: StopInput) {
    const invocation = unwrap(await compose.prepare({ context }));
    const declared = Object.keys(invocation.model.services);

    if (services.some((service) => !declared.includes(service))) {
      return reject('service_unknown');
    }

    return { invocation, declared };
  }
}
