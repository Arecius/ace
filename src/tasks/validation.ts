import type { Manifest } from '@/projects/schemas.ts';
import { closure } from '@/workspaces/selection.ts';

// design.md §8.6: the application's initialization probe result.
export type Freshness = 'initialized' | 'fresh' | 'unknown';

export type DataAuthorization = {
  dataDeletion: boolean;
  freshness: Freshness;
};

// Whether taskId or any of its dependencies is declared destructive.
export function requiresDataDeletion(manifest: Manifest, taskId: string): boolean {
  if (!manifest.tasks[taskId]) {
    return false;
  }

  const graph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([id, task]) => [id, task.dependsOn]),
  );

  const order = closure([taskId], graph);

  if (!order.success) {
    return false;
  }

  return order.data.some((id) => manifest.tasks[id].effect === 'destructive');
}

// Whether taskId or any of its dependencies needs the user's terminal.
export function requiresTerminal(manifest: Manifest, taskId: string): boolean {
  if (!manifest.tasks[taskId]) {
    return false;
  }

  const graph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([id, task]) => [id, task.dependsOn]),
  );

  const order = closure([taskId], graph);

  return order.success && order.data.some((id) => manifest.tasks[id].interactive);
}

// Checks the declared effects of a task and every dependency from the manifest alone, so a
// violation stops the invocation before any Docker call (design.md §15.2). Volumes without an
// explicit affectedVolumes list are resolved against the Compose model later, by planTask.
export function validateTaskEffects(
  manifest: Manifest,
  taskId: string,
  authorization: DataAuthorization,
): string[] {
  if (!manifest.tasks[taskId]) {
    return ['task_unknown'];
  }

  const order = closure(
    [taskId],
    Object.fromEntries(Object.entries(manifest.tasks).map(([id, task]) => [id, task.dependsOn])),
  );

  if (!order.success) {
    return order.errors;
  }

  const errors = order.data.flatMap((id) => effectErrors(manifest, id, authorization));

  return [...new Set(errors)];
}

function effectErrors(
  manifest: Manifest,
  taskId: string,
  authorization: DataAuthorization,
): string[] {
  const task = manifest.tasks[taskId];
  const errors: string[] = [];

  for (const volume of task.affectedVolumes ?? []) {
    const declared = manifest.resources.volumes[volume];

    if (!declared) {
      errors.push('volume_unknown');
    } else if (
      task.effect === 'writes-test-data' &&
      declared.persistent &&
      declared.purpose !== 'test'
    ) {
      errors.push('test_resource_unsafe');
    } else if (task.effect !== 'read-only' && declared.scope === 'external') {
      errors.push('external_resource_mutation');
    }
  }

  if (task.effect === 'destructive' && !authorizesReset(authorization)) {
    errors.push('data_deletion_not_authorized');
  }

  return errors;
}

// A fresh probe means there is no data to lose. Initialized or unknown data needs the caller's
// explicit authorization: unknown freshness never authorizes a reset on its own.
function authorizesReset({ dataDeletion, freshness }: DataAuthorization): boolean {
  return dataDeletion || freshness === 'fresh';
}
