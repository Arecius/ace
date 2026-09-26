import { fail, succeed } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { generateOwnershipLabels } from '@/stacks/ownership.ts';
import { owns } from '@/workspaces/identity.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type StatusInput = {
  project: Project;
  workspace: Workspace | null;
};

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

type StatusOutput = { services: ServiceStatus[] };

function validate({ workspace }: StatusInput): string[] {
  return workspace ? [] : ['workspace_not_found'];
}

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
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const { project } = input;
    const workspace = input.workspace as Workspace;
    const listed = await inspection.listByLabel('container', `dev.ace.workspace=${workspace.id}`);

    if (!listed.success) {
      return listed;
    }

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    // A workspace label alone is not proof of ownership; require the full label set.
    const owned = listed.data.filter((container) =>
      owns(container.Config?.Labels ?? {}, ownership),
    );

    const observed = owned.flatMap((container) => {
      const service = serviceOf(container);

      return service ? [service] : [];
    });

    const names = [...new Set([...workspace.selectedServices, ...observed])];

    const services = names.map((service): ServiceStatus => {
      const container = owned.find((candidate) => serviceOf(candidate) === service);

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

    return succeed({ services });
  });
}
