import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import type { Compose } from '@/stacks/compose.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { proxyRoutesOfContext } from '@/stacks/lib/proxyConfig.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { trySyncProxy } from '@/stacks/operations/proxySync.ts';
import { tryRemoveSharesOfStack } from '@/stacks/operations/shareStop.ts';

type StopInput = {
  compose: Compose;
  docker?: Docker;
  inspection?: DockerInspection;
  context: DerivedContext;
  // The services to stop; none means all.
  services: string[];
};

type ValidatedStop = { invocation: ComposeInvocation; declared: string[] };

/**
 * Stacks.Stop: stops the containers of the named services, or of all, and keeps them. The
 * endpoints of those services stop being shared on the internet.
 *
 * @returns The services stopped.
 * @error `service_unknown`: a named service is not in the Compose model.
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 */
export const Stop = operation({
  name: 'Stacks.Stop',
  validate,
  process,
});

async function validate({ compose, context, services }: StopInput): Promise<ValidatedStop> {
  const invocation = await compose.prepare({ context });
  const declared = Object.keys(invocation.model.services);

  if (services.some((service) => !declared.includes(service))) {
    return reject('service_unknown');
  }

  return { invocation, declared };
}

async function process(
  { compose, docker, inspection, context, services }: StopInput,
  loaded: ValidatedStop,
) {
  const { invocation, declared } = loaded;

  const stopped = await compose.command({
    invocation,
    argv: ['stop', ...services],
    steps: true,
  });

  if (!processSucceeded(stopped)) {
    return rejectTool('docker compose', 'compose_failed', stopped, {
      childExitCode: stopped.exitCode,
    });
  }

  if (docker && inspection) {
    await tryRemoveSharesOfStack({ docker, inspection }, context.composeProject, services);
  }

  if (docker && inspection && proxyRoutesOfContext(context).length > 0) {
    await trySyncProxy({ docker, inspection, workspace: context.workspaceName });
  }

  return { services: services.length ? services : declared };
}
