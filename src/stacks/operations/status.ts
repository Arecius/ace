import { succeed } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { noVariant, type StackVariant } from '@/stacks/variants.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type StatusInput = { context: DerivedContext };

type RuntimeState =
  | 'absent'
  | 'created'
  | 'running'
  | 'healthy'
  | 'unhealthy'
  | 'exited'
  | 'unknown';

type ServiceStatus = {
  service: string;
  containerId: string | null;
  state: RuntimeState;
  exitCode: number | null;
};

// `variant` is the one the stack's containers carry; `name: null` and no `set` when none.
type StatusOutput = { variant: StackVariant; services: ServiceStatus[] };

function runtimeState(container: Inspection): RuntimeState {
  const health = container.State?.Health?.Status;

  if (health === 'healthy' || health === 'unhealthy') {
    return health;
  }

  const status = container.State?.Status;

  if (status === 'running' || status === 'created' || status === 'exited') {
    return status;
  }

  return status === 'dead' ? 'exited' : 'unknown';
}

function serviceOf(container: Inspection): string | undefined {
  return container.Config?.Labels?.['com.docker.compose.service'];
}

export function createStatus({
  inspection,
  trace,
}: {
  inspection: DockerInspection;
  trace: Trace;
}) {
  return operation<StatusInput, StatusOutput>('Stacks.Status', trace, async (input) => {
    const { context } = input;

    // A container belongs to the workspace when its Compose project label is the derived name.
    const owned = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${context.composeProject}`,
    );

    if (!owned.success) {
      return owned;
    }

    const observed = owned.data.flatMap((container) => {
      const service = serviceOf(container);

      return service ? [service] : [];
    });

    const names = [...new Set([...context.manifest.defaults.services, ...observed])];

    const services = names.map((service): ServiceStatus => {
      const container = owned.data.find((candidate) => serviceOf(candidate) === service);

      if (!container) {
        return { service, containerId: null, state: 'absent', exitCode: null };
      }

      return {
        service,
        containerId: container.Id ?? null,
        state: runtimeState(container),
        exitCode: container.State?.ExitCode ?? null,
      };
    });

    return succeed({ variant: input.context.runningVariant ?? noVariant, services });
  });
}
