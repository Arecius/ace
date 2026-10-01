import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { plan, type ComposeModel } from '@/stacks/plan.ts';
import { closure } from '@/workspaces/selection.ts';

type PlannedTask = {
  id: string;
  service: string;
  mode: 'run' | 'exec';
  interactive: boolean;
  argv: string[];
  effect: string;
  affectedVolumes: string[];
  prerequisites: string[];
};

type TaskPlan = {
  tasks: PlannedTask[];
  builds: string[];
  repositories: string[];
  startupRoots: string[];
};

export function planTask(
  manifest: Manifest,
  model: ComposeModel,
  taskId: string,
  forwarded: string[],
): OperationResult<TaskPlan> {
  const requested = manifest.tasks[taskId];

  if (!requested) {
    return fail('task_unknown');
  }

  if (forwarded.length && requested.forwardArgs !== 'append') {
    return fail('task_arguments_not_allowed');
  }

  const graph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([id, task]) => [id, task.dependsOn]),
  );

  const order = closure([taskId], graph);

  if (!order.success) {
    return order;
  }

  const tasks: PlannedTask[] = [];
  const builds = new Set<string>();
  const repositories = new Set<string>();

  for (const id of order.data) {
    const task = manifest.tasks[id];
    const prerequisites = plan(manifest, model, task.requires);
    const requirements = plan(manifest, model, [task.service, ...task.requires]);

    if (!prerequisites.success) {
      return prerequisites;
    }

    if (!requirements.success) {
      return requirements;
    }

    const targetVolumes = mountedVolumes(model, [task.service]);
    const allVolumes = mountedVolumes(model, [task.service, ...prerequisites.data.runtime]);
    const affectedVolumes = task.affectedVolumes ?? allVolumes;
    const errors = validateVolumes(manifest, model, task.effect, targetVolumes, affectedVolumes);

    if (errors.length) {
      return fail(...errors);
    }

    requirements.data.builds.forEach((service) => {
      builds.add(service);
    });

    requirements.data.repositories.forEach((repository) => {
      repositories.add(repository);
    });

    const extraArguments = id === taskId ? forwarded : [];
    const command = extraArguments.length ? (task.targetedArgv ?? task.argv) : task.argv;

    tasks.push({
      id,
      service: task.service,
      mode: task.mode,
      interactive: task.interactive ?? false,
      argv: [...command, ...extraArguments],
      effect: task.effect,
      affectedVolumes,
      prerequisites: prerequisites.data.runtime,
    });
  }

  return succeed({
    tasks,
    builds: [...builds],
    repositories: [...repositories],
    startupRoots: [...manifest.defaults.services],
  });
}

function mountedVolumes(model: ComposeModel, services: string[]): string[] {
  const volumes = services.flatMap((service) =>
    (model.services[service]?.volumes ?? [])
      .filter((mount) => mount.type === 'volume' && mount.source)
      .map((mount) => mount.source!),
  );

  return [...new Set(volumes)].sort();
}

function validateVolumes(
  manifest: Manifest,
  model: ComposeModel,
  effect: string,
  targetVolumes: string[],
  affectedVolumes: string[],
): string[] {
  const errors: string[] = [];
  const persistent = (volume: string) => manifest.resources.volumes[volume]?.persistent !== false;

  if (targetVolumes.some((volume) => persistent(volume) && !affectedVolumes.includes(volume))) {
    errors.push('affected_volumes_incomplete');
  }

  for (const volume of affectedVolumes) {
    if (!model.volumes[volume]) {
      errors.push('volume_unknown');
    }

    if (
      effect === 'writes-test-data' &&
      persistent(volume) &&
      manifest.resources.volumes[volume]?.purpose !== 'test'
    ) {
      errors.push('test_resource_unsafe');
    }

    if (effect !== 'read-only' && model.volumes[volume]?.external) {
      errors.push('external_resource_mutation');
    }
  }

  return [...new Set(errors)];
}
