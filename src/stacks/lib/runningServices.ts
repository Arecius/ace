import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { Inspection } from '@/infrastructure/docker.ts';

// A service another service waits on with service_completed_successfully is a one-shot.
export function oneShotServices(model: ComposeModel): Set<string> {
  const oneShots = new Set<string>();

  for (const service of Object.values(model.services)) {
    const dependencies = service.depends_on;

    if (dependencies && !Array.isArray(dependencies)) {
      for (const [name, edge] of Object.entries(dependencies)) {
        const condition = (edge as { condition?: unknown } | null)?.condition;

        if (condition === 'service_completed_successfully') {
          oneShots.add(name);
        }
      }
    }
  }

  return oneShots;
}

export function inspectedLabels(inspection: Inspection): Record<string, string> | undefined {
  return inspection.Config?.Labels ?? inspection.Labels ?? undefined;
}

// The container of a service among a project's containers.
export function containerOfService(owned: Inspection[], service: string): Inspection | undefined {
  return owned.find(
    (candidate) => inspectedLabels(candidate)?.['com.docker.compose.service'] === service,
  );
}

// The services that already have what `up` would give them: a running container, or, for a one-shot
// service, a container that finished successfully.
export function settledServices(
  owned: Inspection[],
  runtime: string[],
  oneShots: Set<string>,
): string[] {
  return runtime.filter((service) =>
    owned.some((container) => isSettled(container, service, oneShots)),
  );
}

function isSettled(container: Inspection, service: string, oneShots: Set<string>): boolean {
  const status = container.State?.Status;

  return (
    inspectedLabels(container)?.['com.docker.compose.service'] === service &&
    (status === 'running' ||
      (oneShots.has(service) && status === 'exited' && container.State?.ExitCode === 0))
  );
}
