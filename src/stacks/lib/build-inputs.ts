import { join, normalize, relative, resolve } from '@std/path';
import type { ComposeModel } from '@/infrastructure/compose-model.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

// Shared images are keyed by the resolved build settings, Dockerfile and the local context as
// Docker sees it: working files, modes, directories and symlink text, filtered by Docker's ignore
// rules. Git's index is not a context inventory (and captured Git listings can be truncated).
// Unsupported or unreadable inputs are built without a shared tag, never reused.

export const hashLength = 32;

async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }

  return value;
}

type IgnoreRule = { include: boolean; pattern: string; match: RegExp };

// Docker uses Go filepath patterns, plus **, rooted at the context. A rule also applies to a
// path's parents; later ! rules can include children of an excluded directory.
function ignoreRules(text: string): IgnoreRule[] {
  return text
    .replace(/^\uFEFF/, '')
    .split('\n')
    .flatMap((line) => {
      if (line.startsWith('#') || !line.trim()) {
        return [];
      }

      const include = line.trim().startsWith('!');
      const value = (include ? line.trim().slice(1) : line).trim();

      if (!value) {
        throw new Error('invalid Docker ignore pattern');
      }

      const cleaned = normalize(value);
      const pattern = cleaned.replace(/^\//, '').replace(/\/$/, '');

      if (!pattern || pattern === '!') {
        throw new Error('invalid Docker ignore pattern');
      }

      if (pattern === '.') {
        return [];
      }

      let expression = '^';

      for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i];

        if (char === '*' && pattern[i + 1] === '*') {
          i += 1;

          if (pattern[i + 1] === '/') {
            i += 1;
          }

          const suffix = pattern.slice(i + 1);
          const literalSuffix = i === 1 && !/[*?\\[\]]/.test(suffix);

          expression +=
            i === pattern.length - 1 || (literalSuffix && pattern[2] !== '/') ? '.*' : '(?:.*/)?';
        } else if (char === '*') {
          expression += '[^/]*';
        } else if (char === '?') {
          expression += '[^/]';
        } else if (char === '\\') {
          i += 1;

          if (i === pattern.length || /[a-z0-9]/i.test(pattern[i])) {
            throw new Error('invalid Docker ignore escape');
          }

          expression += pattern[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
        } else if (char === '[') {
          const end = pattern.indexOf(']', i + 1);
          const content = pattern.slice(i + 1, end);

          // Simple Go character classes have the same grammar here. Escaped or nested classes
          // need a Go parser; refuse sharing rather than treating them as different patterns.
          if (end === -1 || !content || /[\\[]/.test(content)) {
            throw new Error('unsupported Docker ignore character class');
          }

          expression += pattern.slice(i, end + 1);
          i = end;
        } else if (char === '^') {
          // Moby's regexp compiler treats this differently from a literal filepath pattern.
          throw new Error('unsupported Docker ignore caret');
        } else if (char === ']') {
          throw new Error('invalid Docker ignore character class');
        } else {
          expression += char.replace(/[.+()|{}$^]/g, '\\$&');
        }
      }

      return [{ include, pattern, match: new RegExp(`${expression}$`, 'u') }];
    });
}

function ignored(path: string, rules: IgnoreRule[]): boolean {
  const parts = path.split('/');
  const parents = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  let excluded = false;

  for (const rule of rules) {
    if (rule.include === excluded && parents.some((parent) => rule.match.test(parent))) {
      excluded = !rule.include;
    }
  }

  return excluded;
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

async function contextFiles(folder: string, rules: IgnoreRule[]): Promise<unknown[]> {
  const files: unknown[] = [];

  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = (await Array.fromAsync(Deno.readDir(directory))).sort((a, b) =>
      a.name < b.name ? -1 : Number(a.name > b.name),
    );

    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const excluded = ignored(path, rules);
      const full = join(directory, entry.name);

      const includedChild = rules.some((rule) => {
        const rulePrefix = rule.pattern.split(/[*?\\[\]]/)[0];

        return rule.include && (rulePrefix.startsWith(`${path}/`) || path.startsWith(rulePrefix));
      });

      if (!excluded || (entry.isDirectory && includedChild)) {
        const info = await Deno.lstat(full);

        if (!excluded) {
          const metadata = [path, (info.mode ?? 0) % 0o10000, info.uid, info.gid];

          if (info.isSymlink) {
            files.push([...metadata, 'link', await Deno.readLink(full)]);
          } else if (info.isFile && (info.nlink ?? 1) === 1) {
            files.push([...metadata, 'file', await sha256(await Deno.readFile(full))]);
          } else if (info.isDirectory) {
            files.push([...metadata, 'directory']);
          } else {
            throw new Error('unsupported context entry');
          }
        }

        if (info.isDirectory) {
          await walk(full, path);
        }
      }
    }
  }

  await walk(folder, '');

  return files;
}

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

  // Remote and additional contexts need their own immutable identity. Without one, build.
  if (
    /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(declaredFolder) ||
    (build.additional_contexts && Object.keys(build.additional_contexts).length) ||
    (build.args && Object.values(build.args).some((value) => value === null)) ||
    (build.secrets && Object.keys(build.secrets).length) ||
    (build.ssh && Object.keys(build.ssh).length)
  ) {
    return null;
  }

  try {
    const folder = resolve(context.project.root, declaredFolder);
    let dockerfile: string | null = null;
    let ignore: string | null = null;

    if (typeof build.dockerfile_inline !== 'string') {
      const path = resolve(
        folder,
        typeof build.dockerfile === 'string' ? build.dockerfile : 'Dockerfile',
      );

      dockerfile = await sha256(await Deno.readFile(path));
      ignore = await optionalText(`${path}.dockerignore`);
      build.dockerfile = relative(folder, path);
    }

    ignore ??= await optionalText(join(folder, '.dockerignore'));
    const files = await contextFiles(folder, ignoreRules(ignore ?? ''));
    delete build.context;

    return (
      await sha256(
        JSON.stringify(
          canonical({
            version: 3,
            // Compose's service platform also selects the build target, outside build settings.
            platform: model.services[service]?.platform ?? null,
            build,
            dockerfile,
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
