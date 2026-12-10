import { join } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';

// A repository checkout as the Git mounts see it: its root, the primary Git directory of a
// worktree (null for a checkout with a real `.git`) and its alternate object directories.
export type Checkout = { root: string; gitDirectory: string | null; alternates: string[] };

type GitBind = { type: 'bind'; source: string; target: string; read_only: true };

// The Compose file Ace writes into the workspace's own `.ace` folder.
export function gitMountsFile(workspaceRoot: string): string {
  return join(workspaceRoot, '.ace', 'git-mounts.json');
}

// The Git directories a service needs for a checkout its binds hold; none when they hold none.
export function mountedDirectories(checkout: Checkout, sources: string[]): string[] {
  const { root, gitDirectory, alternates } = checkout;

  if (!sources.some((source) => contains(source, root))) {
    return [];
  }

  const common =
    gitDirectory && !sources.some((source) => contains(source, gitDirectory)) ? [gitDirectory] : [];

  // A repository bind may map to /app: alternates still need their host absolute paths.
  return [...common, ...alternates];
}

// The Compose override that mounts each service's Git directories read-only at their own path;
// null when no service needs one.
export function gitMountsOverride(needed: Record<string, string[]>) {
  if (!Object.keys(needed).length) {
    return null;
  }

  const services = Object.fromEntries(
    Object.entries(needed).map(([name, directories]) => [name, { volumes: gitBinds(directories) }]),
  );

  return { services };
}

function gitBinds(directories: string[]): GitBind[] {
  return directories.map((directory) => ({
    type: 'bind',
    source: directory,
    target: directory,
    read_only: true,
  }));
}
