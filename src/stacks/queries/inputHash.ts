import { join, relative, resolve } from '@std/path';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import {
  canonical,
  hashLength,
  type IgnoreRule,
  ignored,
  ignoreRules,
  includesChild,
  needsOwnIdentity,
  sha256,
} from '@/stacks/lib/buildInputs.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

// Read only by `Stacks.Build`; kept apart from it for its size. What the hash covers is said in
// stacks/lib/buildInputs.ts.

// The hash of one service's build inputs, or null when they cannot be read.
export async function inputHash(
  context: DerivedContext,
  model: ComposeModel,
  service: string,
): Promise<string | null> {
  const declared = model.services[service]?.build;

  if (!declared) {
    return null;
  }

  const build: Record<string, unknown> =
    typeof declared === 'string' ? { context: declared } : { ...declared };

  const declaredFolder = typeof build.context === 'string' ? build.context : '.';

  if (needsOwnIdentity(build, declaredFolder)) {
    return null;
  }

  try {
    const folder = resolve(context.project.root, declaredFolder);
    const inputs = await dockerfileInputs(folder, build);

    if (inputs.relativePath !== null) {
      build.dockerfile = inputs.relativePath;
    }

    const ignore = inputs.ignore ?? (await optionalText(join(folder, '.dockerignore')));
    const files = await contextFiles(folder, '', ignoreRules(ignore ?? ''));
    delete build.context;

    return (
      await sha256(
        JSON.stringify(
          canonical({
            version: 3,
            // Compose's service platform also selects the build target, outside build settings.
            platform: model.services[service]?.platform ?? null,
            build,
            dockerfile: inputs.hash,
            ignore,
            files,
          }),
        ),
      )
    ).slice(0, hashLength);
  } catch {
    // Hashing is only an optimization. Unreadable files, invalid ignore rules and unsupported
    // filesystem entries must never turn a partial inventory into a reusable image tag.
    return null;
  }
}

async function optionalText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}

// Every entry of the context that Docker would send, in a stable order, as a list that says what
// each holds.
async function contextFiles(
  directory: string,
  prefix: string,
  rules: IgnoreRule[],
): Promise<unknown[]> {
  const entries = (await Array.fromAsync(Deno.readDir(directory))).sort(byName);
  const files: unknown[] = [];

  for (const entry of entries) {
    files.push(...(await contextEntry(directory, prefix, entry, rules)));
  }

  return files;
}

function byName(a: Deno.DirEntry, b: Deno.DirEntry): number {
  return a.name < b.name ? -1 : Number(a.name > b.name);
}

// The entry itself unless it is ignored, then what a directory holds.
async function contextEntry(
  directory: string,
  prefix: string,
  entry: Deno.DirEntry,
  rules: IgnoreRule[],
): Promise<unknown[]> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  const excluded = ignored(path, rules);
  const full = join(directory, entry.name);

  if (excluded && !(entry.isDirectory && includesChild(rules, path))) {
    return [];
  }

  const info = await Deno.lstat(full);
  const files: unknown[] = excluded ? [] : [await describeEntry(path, full, info)];

  if (info.isDirectory) {
    files.push(...(await contextFiles(full, path, rules)));
  }

  return files;
}

async function describeEntry(path: string, full: string, info: Deno.FileInfo): Promise<unknown> {
  const metadata = [path, (info.mode ?? 0) % 0o10000, info.uid, info.gid];

  if (info.isSymlink) {
    return [...metadata, 'link', await Deno.readLink(full)];
  }

  if (info.isFile && (info.nlink ?? 1) === 1) {
    return [...metadata, 'file', await sha256(await Deno.readFile(full))];
  }

  if (info.isDirectory) {
    return [...metadata, 'directory'];
  }

  throw new Error('unsupported context entry');
}

// The Dockerfile's hash, its own ignore rules and its path from the context; all null for an
// inline Dockerfile.
type DockerfileInputs = { hash: string | null; ignore: string | null; relativePath: string | null };

async function dockerfileInputs(
  folder: string,
  build: Record<string, unknown>,
): Promise<DockerfileInputs> {
  if (typeof build.dockerfile_inline === 'string') {
    return { hash: null, ignore: null, relativePath: null };
  }

  const path = resolve(
    folder,
    typeof build.dockerfile === 'string' ? build.dockerfile : 'Dockerfile',
  );

  const hash = await sha256(await Deno.readFile(path));
  const ignore = await optionalText(`${path}.dockerignore`);

  return { hash, ignore, relativePath: relative(folder, path) };
}
