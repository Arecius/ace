import { dirname, join, resolve } from '@std/path';
import type { Manifest } from '@/projects/schemas.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';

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
async function gitDirectoriesByService({
  manifest,
  projectRoot,
  model,
  alternatesOnly,
}: {
  manifest: Manifest;
  projectRoot: string;
  model: ComposeModel;
  alternatesOnly: boolean;
}): Promise<Record<string, string[]>> {
  const checkouts: { root: string; gitDirectory: string | null; alternates: string[] }[] = [];

  for (const repository of Object.values(manifest.repositories)) {
    const root = await canonical(resolve(projectRoot, repository.path));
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

    const directories = checkouts.flatMap(({ root, gitDirectory, alternates }) => {
      if (!sources.some((source) => contains(source, root))) {
        return [];
      }

      const common =
        gitDirectory && !sources.some((source) => contains(source, gitDirectory))
          ? [gitDirectory]
          : [];

      // A repository bind may map to /app: alternates still need their host absolute paths.
      return [...common, ...alternates];
    });

    const unique = [...new Set(directories)];

    if (unique.length) {
      needed[name] = unique;
    }
  }

  return needed;
}

// Writes the Compose file that mounts those Git directories read-only at their own path, or removes
// it when none is needed. Returns the file to pass to Compose, or `null`.
export async function writeGitMounts({
  manifest,
  projectRoot,
  workspaceRoot,
  model,
  alternatesOnly = false,
}: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
  model: ComposeModel;
  alternatesOnly?: boolean;
}): Promise<string | null> {
  const file = gitMountsFile(workspaceRoot);
  const needed = await gitDirectoriesByService({ manifest, projectRoot, model, alternatesOnly });

  if (!Object.keys(needed).length) {
    await Deno.remove(file).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    });

    return null;
  }

  const services = Object.fromEntries(
    Object.entries(needed).map(([name, directories]) => [
      name,
      {
        volumes: directories.map(
          (directory): GitBind => ({
            type: 'bind',
            source: directory,
            target: directory,
            read_only: true,
          }),
        ),
      },
    ]),
  );

  const text = `${JSON.stringify({ services }, null, 2)}\n`;

  if ((await readText(file)) !== text) {
    await Deno.mkdir(dirname(file), { recursive: true });
    await Deno.writeTextFile(file, text);
  }

  return file;
}

// Git resolves relative alternates from the object directory containing info/alternates.
export async function alternateObjectDirectories(
  objects: string,
  warn: (message: string) => void = (message) => {
    Deno.stderr.writeSync(new TextEncoder().encode(`${message}\n`));
  },
): Promise<string[]> {
  const visited = new Set([await canonical(objects)]);
  const directories: string[] = [];

  async function visitEntry(directory: string, entry: string): Promise<void> {
    if (!entry || entry.startsWith('#')) {
      return;
    }

    // Git requests this spelling inside the container, even when the host path is a symlink.
    const alternate = resolve(directory, entry);
    const identity = await canonical(alternate);

    if (visited.has(identity)) {
      return;
    }

    visited.add(identity);

    const exists = await Deno.stat(alternate).catch((error) => {
      if (error instanceof Deno.errors.NotFound) {
        return null;
      }

      throw error;
    });

    if (!exists?.isDirectory) {
      warn(`Warning: skipping missing Git alternate object directory: ${alternate}`);

      return;
    }

    directories.push(alternate);
    await visit(alternate);
  }

  async function visit(directory: string): Promise<void> {
    const text = await readText(join(directory, 'info', 'alternates'));

    for (const line of text?.split(/\r?\n/) ?? []) {
      await visitEntry(directory, line.trim());
    }
  }

  await visit(resolve(objects));

  return directories;
}
