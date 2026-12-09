import { dirname, join, resolve } from '@std/path';
import { checkoutAnchor } from '@/projects/lib/ownCheckout.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import { type ComposeModel } from '@/infrastructure/composeModel.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';

type Checkout = { root: string; gitDirectory: string | null; alternates: string[] };

type GitMountsRequest = {
  manifest: Manifest;
  projectRoot: string;
  model: ComposeModel;
  alternatesOnly: boolean;
};

type WriteGitMountsRequest = Omit<GitMountsRequest, 'alternatesOnly'> & {
  workspaceRoot: string;
  alternatesOnly?: boolean;
};

type GitBind = { type: 'bind'; source: string; target: string; read_only: true };

// The Compose file Ace writes into the workspace's own `.ace` folder.
export function gitMountsFile(workspaceRoot: string): string {
  return join(workspaceRoot, '.ace', 'git-mounts.json');
}

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.IsADirectory) {
      return null;
    }

    throw error;
  }
}

// A worktree's `.git` is a file naming its folder in the primary Git directory, and that folder's
// `commondir` names the primary Git directory itself. `null` for a checkout with a real `.git`.
async function sharedGitDirectory(checkout: string): Promise<string | null> {
  const pointer = await readText(join(checkout, '.git'));
  const gitdir = pointer?.match(/^gitdir: (.+)$/m)?.[1]?.trim();

  if (!gitdir) {
    return null;
  }

  const own = resolve(checkout, gitdir);
  const common = (await readText(join(own, 'commondir')))?.trim();

  return canonical(common ? resolve(own, common) : own);
}

// For each service, the Git directories its bind mounts point at but do not contain: a bind that
// holds a worktree's root lets Git inside the container find `.git`, and then its target.
async function gitDirectoriesByService(
  request: GitMountsRequest,
): Promise<Record<string, string[]>> {
  const { manifest, projectRoot, model, alternatesOnly } = request;
  const { projectPath } = await checkoutOf(manifest, projectRoot);
  // Below the top of its repository the project's checkout is the whole worktree above it.
  const anchor = projectPath ? checkoutAnchor(manifest, projectRoot, projectPath) : projectRoot;
  const checkouts: Checkout[] = [];

  for (const repository of Object.values(manifest.repositories)) {
    const root = await canonical(resolve(anchor, repository.path));
    const gitDirectory = await sharedGitDirectory(root);

    const alternates = await alternateObjectDirectories(
      join(gitDirectory ?? join(root, '.git'), 'objects'),
    );

    if (alternates.length || (!alternatesOnly && gitDirectory)) {
      checkouts.push({ root, gitDirectory, alternates });
    }
  }

  const needed: Record<string, string[]> = {};

  for (const [name, service] of Object.entries(model.services)) {
    const sources: string[] = [];

    for (const mount of service.volumes ?? []) {
      if (mount.type === 'bind' && mount.source) {
        sources.push(await canonical(mount.source));
      }
    }

    const unique = [
      ...new Set(checkouts.flatMap((checkout) => mountedDirectories(checkout, sources))),
    ];

    if (unique.length) {
      needed[name] = unique;
    }
  }

  return needed;
}

// The Git directories a service needs for a checkout its binds hold; none when they hold none.
function mountedDirectories(checkout: Checkout, sources: string[]): string[] {
  const { root, gitDirectory, alternates } = checkout;

  if (!sources.some((source) => contains(source, root))) {
    return [];
  }

  const common =
    gitDirectory && !sources.some((source) => contains(source, gitDirectory)) ? [gitDirectory] : [];

  // A repository bind may map to /app: alternates still need their host absolute paths.
  return [...common, ...alternates];
}

// Writes the Compose file that mounts those Git directories read-only at their own path, or removes
// it when none is needed. Returns the file to pass to Compose, or `null`.
export async function writeGitMounts(request: WriteGitMountsRequest): Promise<string | null> {
  const { manifest, projectRoot, workspaceRoot, model, alternatesOnly = false } = request;
  const file = gitMountsFile(workspaceRoot);
  const needed = await gitDirectoriesByService({ manifest, projectRoot, model, alternatesOnly });

  if (!Object.keys(needed).length) {
    await Deno.remove(file).catch(missingAsNull);

    return null;
  }

  const services = Object.fromEntries(
    Object.entries(needed).map(([name, directories]) => [name, { volumes: gitBinds(directories) }]),
  );

  const text = `${JSON.stringify({ services }, null, 2)}\n`;

  if ((await readText(file)) !== text) {
    await Deno.mkdir(dirname(file), { recursive: true });
    await Deno.writeTextFile(file, text);
  }

  return file;
}

function gitBinds(directories: string[]): GitBind[] {
  return directories.map((directory) => ({
    type: 'bind',
    source: directory,
    target: directory,
    read_only: true,
  }));
}

// Git resolves relative alternates from the object directory containing info/alternates.
export async function alternateObjectDirectories(
  objects: string,
  warn: (message: string) => void = warnOnStderr,
): Promise<string[]> {
  const visited = new Set([await canonical(objects)]);

  return alternatesIn(resolve(objects), visited, warn);
}

function warnOnStderr(message: string): void {
  Deno.stderr.writeSync(new TextEncoder().encode(`${message}\n`));
}

// The alternates the directory names, each followed by the ones it names in turn; `visited` keeps
// a directory from being walked twice.
async function alternatesIn(
  directory: string,
  visited: Set<string>,
  warn: (message: string) => void,
): Promise<string[]> {
  const text = await readText(join(directory, 'info', 'alternates'));
  const directories: string[] = [];

  for (const line of text?.split(/\r?\n/) ?? []) {
    directories.push(...(await alternateOf(directory, line.trim(), visited, warn)));
  }

  return directories;
}

async function alternateOf(
  directory: string,
  entry: string,
  visited: Set<string>,
  warn: (message: string) => void,
): Promise<string[]> {
  if (!entry || entry.startsWith('#')) {
    return [];
  }

  // Git requests this spelling inside the container, even when the host path is a symlink.
  const alternate = resolve(directory, entry);
  const identity = await canonical(alternate);

  if (visited.has(identity)) {
    return [];
  }

  visited.add(identity);

  const exists = await Deno.stat(alternate).catch(missingAsNull);

  if (!exists?.isDirectory) {
    warn(`Warning: skipping missing Git alternate object directory: ${alternate}`);

    return [];
  }

  return [alternate, ...(await alternatesIn(alternate, visited, warn))];
}
