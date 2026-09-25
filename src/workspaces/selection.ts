import { fail, type OperationResult, succeed } from '@/core/operation.ts';

export function closure(
  roots: string[],
  graph: Record<string, string[]>,
): OperationResult<string[]> {
  const visited = new Set<string>();
  const stack: string[] = [];
  let error: string | undefined;

  function visit(key: string): void {
    if (error || visited.has(key)) {
      return;
    }

    if (stack.includes(key)) {
      error = `cycle:${[...stack.slice(stack.indexOf(key)), key].join(' → ')}`;

      return;
    }

    if (!Object.hasOwn(graph, key)) {
      error = 'reference_unknown';

      return;
    }

    stack.push(key);

    for (const dependency of [...graph[key]].sort()) {
      visit(dependency);
    }

    stack.pop();
    visited.add(key);
  }

  for (const root of roots) {
    visit(root);
  }

  return error
    ? fail(error.startsWith('cycle:') ? 'dependency_cycle' : error)
    : succeed([...visited]);
}

export function cyclePath(roots: string[], graph: Record<string, string[]>): string[] | null {
  const visited = new Set<string>();

  function visit(key: string, stack: string[]): string[] | null {
    if (stack.includes(key)) {
      return [...stack.slice(stack.indexOf(key)), key];
    }

    if (visited.has(key)) {
      return null;
    }

    for (const next of [...(graph[key] ?? [])].sort()) {
      const cycle = visit(next, [...stack, key]);

      if (cycle) {
        return cycle;
      }
    }

    visited.add(key);

    return null;
  }

  for (const root of roots) {
    const cycle = visit(root, []);

    if (cycle) {
      return cycle;
    }
  }

  return null;
}
