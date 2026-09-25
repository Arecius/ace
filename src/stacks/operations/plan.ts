import { fail, succeed } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';
import type { Project } from '@/projects/schemas.ts';
import { plan } from '@/stacks/plan.ts';
import { provisionalWorkspace, provisionalPorts } from '@/workspaces/provisional.ts';

type PlanInput = {
  installation: Installation;
  project: Project;
  workspace: Workspace | null;
  services: string[];
};

export function createPlan({
  state,
  compose,
  trace,
}: {
  state: State;
  compose: Compose;
  trace: Trace;
}) {
  return operation(
    'Stacks.Plan',
    trace,
    async ({ installation, project, workspace, services }: PlanInput) => {
      const registry = await state.read();

      if (!registry.success) {
        return registry;
      }

      const selectedWorkspace = workspace ?? provisionalWorkspace(installation, project);

      const savedReservations = registry.data.reservations.filter(
        (reservation) => reservation.workspaceId === selectedWorkspace.id,
      );

      const reservations = workspace
        ? savedReservations
        : provisionalPorts(project, selectedWorkspace);

      const roots = services.length ? services : selectedWorkspace.selectedServices;

      if (roots.includes('all') && roots.length > 1) {
        return fail('arguments_invalid');
      }

      const selectedRoots = roots[0] === 'all' ? selectedWorkspace.selectedServices : roots;

      if (project.unresolvedDefinitions?.length) {
        return succeed({
          roots: selectedRoots,
          runtime: [],
          builds: [],
          repositories: [],
          provisional: !workspace,
          unresolved: project.unresolvedDefinitions.map((path) => ({
            id: 'definition_missing',
            path,
          })),
        });
      }

      const prepared = await compose.prepare({
        project,
        workspace: selectedWorkspace,
        reservations,
        overlay: false,
      });

      if (!prepared.success) {
        return prepared;
      }

      const planned = plan(project.manifest, prepared.data.model, selectedRoots);

      return planned.success ? succeed({ ...planned.data, provisional: !workspace }) : planned;
    },
  );
}
