import { succeed } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';
import type { Project } from '@/projects/schemas.ts';
import { provisionalWorkspace, provisionalPorts } from '@/workspaces/provisional.ts';
import { planTask } from '@/tasks/plan.ts';

type PlanInput = {
  installation: Installation;
  project: Project;
  workspace: Workspace | null;
  task: string;
  forwarded: string[];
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
    'Tasks.Plan',
    trace,
    async ({ installation, project, workspace, task, forwarded }: PlanInput) => {
      const registry = await state.read();

      if (!registry.success) {
        return registry;
      }

      const selectedWorkspace = workspace ?? provisionalWorkspace(installation, project);

      const reservations = workspace
        ? registry.data.reservations.filter((entry) => entry.workspaceId === workspace.id)
        : provisionalPorts(project, selectedWorkspace);

      const prepared = await compose.prepare({
        project,
        workspace: selectedWorkspace,
        reservations,
        overlay: false,
      });

      if (!prepared.success) {
        return prepared;
      }

      const planned = planTask(project.manifest, prepared.data.model, task, forwarded);

      return planned.success
        ? succeed({
            ...planned.data,
            startupRoots: selectedWorkspace.selectedServices,
            provisional: !workspace,
          })
        : planned;
    },
  );
}
