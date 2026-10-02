import type { Manifest } from '@/projects/schemas.ts';
import { closure } from '@/workspaces/selection.ts';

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
