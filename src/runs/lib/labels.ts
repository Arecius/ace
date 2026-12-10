// The only label Ace puts on anything: the operation that created a task container, so an
// interrupted task can remove exactly its own container. Ownership of everything else is
// Compose's own `com.docker.compose.project` label.
const LABEL_PREFIX = 'dev.ace';

/**
 * Generate operation labels for task resources: dev.ace.operation=<uuid>.
 */
export function generateOperationLabels(operationId: string): Record<string, string> {
  return { [`${LABEL_PREFIX}.operation`]: operationId };
}

// The labels of the project's containers that a run (a task, a pull, a teardown) made.
export function operationContainerLabels(project: string): string[] {
  return [`com.docker.compose.project=${project}`, 'dev.ace.operation'];
}
