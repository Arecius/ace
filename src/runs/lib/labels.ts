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

// The containers of the project that a run (a task, a pull, a teardown) made.
export function operationContainersArgv(project: string): string[] {
  return [
    'ps',
    '--all',
    '--quiet',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--filter',
    'label=dev.ace.operation',
  ];
}
