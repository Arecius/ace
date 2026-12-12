import { RestartComposeServices } from '@/docker/operations/restartComposeServices.ts';
import { Prepare } from '@/stacks/operations/prepare.ts';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import type { ComposeInvocation, Compose } from '@/docker/docker.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type RestartInput = {
  compose: Compose;
  context: DerivedContext;
  services: string[];
};

type ValidatedRestart = { invocation: ComposeInvocation; declared: string[] };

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
  process,
});

async function validate({ compose, context, services }: RestartInput): Promise<ValidatedRestart> {
  const invocation = await Prepare.execute({ compose, context });
  const declared = Object.keys(invocation.model.services);

  if (services.some((service) => !declared.includes(service))) {
    return reject('service_unknown');
  }

  return { invocation, declared };
}

async function process({ compose, services }: RestartInput, loaded: ValidatedRestart) {
  const { invocation, declared } = loaded;

  const restarted = await RestartComposeServices.execute({ compose, invocation, services });

  if (!processSucceeded(restarted)) {
    return rejectTool('docker compose', 'compose_failed', restarted, {
      childExitCode: restarted.exitCode,
    });
  }

  return { services: services.length ? services : declared };
}
