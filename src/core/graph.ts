import { reject } from '@/core/operation.ts';

export function closure(roots: string[], graph: Record<string, string[]>): string[] {
  const visited = new Set<string>();
  const stack: string[] = [];

  function visit(key: string): void {
    if (visited.has(key)) {
      return;
    }

    if (stack.includes(key)) {
      reject('dependency_cycle');
    }

    if (!Object.hasOwn(graph, key)) {
      reject('reference_unknown');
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

  return [...visited];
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
