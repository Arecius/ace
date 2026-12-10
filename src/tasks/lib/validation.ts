import type { Manifest } from '@/projects/schemas.ts';
import { Rejection } from '@/core/operation.ts';
import { closure } from '@/core/graph.ts';

// Whether taskId or any of its dependencies needs the user's terminal.
export function requiresTerminal(manifest: Manifest, taskId: string): boolean {
  if (!manifest.tasks[taskId]) {
    return false;
  }

  const graph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([id, task]) => [id, task.dependsOn]),
  );

  try {
    return closure([taskId], graph).some((id) => manifest.tasks[id].interactive);
  } catch (error) {
    if (error instanceof Rejection) {
      return false;
    }

    throw error;
  }
}
