import { reject } from '@/core/operation.ts';

export function closure(roots: string[], graph: Record<string, string[]>): string[] {
  const visited = new Set<string>();
  const stack: string[] = [];

  for (const root of roots) {
    visitClosure(root, graph, visited, stack);
  }

  return [...visited];
}

export function cyclePath(roots: string[], graph: Record<string, string[]>): string[] | null {
  const visited = new Set<string>();

  for (const root of roots) {
    const cycle = visitCycle(root, [], graph, visited);

    if (cycle) {
      return cycle;
    }
  }

  return null;
}

function visitClosure(
  key: string,
  graph: Record<string, string[]>,
  visited: Set<string>,
  stack: string[],
): void {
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
    visitClosure(dependency, graph, visited, stack);
  }

  stack.pop();
  visited.add(key);
}

function visitCycle(
  key: string,
  stack: string[],
  graph: Record<string, string[]>,
  visited: Set<string>,
): string[] | null {
  if (stack.includes(key)) {
    return [...stack.slice(stack.indexOf(key)), key];
  }

  if (visited.has(key)) {
    return null;
  }

  for (const next of [...(graph[key] ?? [])].sort()) {
    const cycle = visitCycle(next, [...stack, key], graph, visited);

    if (cycle) {
      return cycle;
    }
  }

  visited.add(key);

  return null;
}
