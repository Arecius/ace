import { join, normalize, relative, resolve } from '@std/path';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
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
  const rules: IgnoreRule[] = [];

  for (const line of text.replace(/^\uFEFF/, '').split('\n')) {
    const rule = parseIgnoreRule(line);

    if (rule) {
      rules.push(rule);
    }
  }

  return rules;
}

// Null for a line that says nothing: a comment, a blank or the context itself.
function parseIgnoreRule(line: string): IgnoreRule | null {
  if (line.startsWith('#') || !line.trim()) {
    return null;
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
    return null;
  }

  let expression = '^';

  for (let i = 0; i < pattern.length; i += 1) {
    const token = expressionToken(pattern, i);

    expression += token.text;
    i = token.last;
  }

  return { include, pattern, match: new RegExp(`${expression}$`, 'u') };
}

// The regular expression of what starts at `start`, and the index of the last character it took.
type Token = { text: string; last: number };

function expressionToken(pattern: string, start: number): Token {
  const char = pattern[start];

  if (char === '*' && pattern[start + 1] === '*') {
    return doubleStar(pattern, start);
  }

  if (char === '*') {
    return { text: '[^/]*', last: start };
  }

  if (char === '?') {
    return { text: '[^/]', last: start };
  }

  if (char === '\\') {
    return escaped(pattern, start);
  }

  if (char === '[') {
    return characterClass(pattern, start);
  }

  if (char === '^') {
    // Moby's regexp compiler treats this differently from a literal filepath pattern.
    throw new Error('unsupported Docker ignore caret');
  }

  if (char === ']') {
    throw new Error('invalid Docker ignore character class');
  }

  return { text: char.replace(/[.+()|{}$^]/g, '\\$&'), last: start };
}

function doubleStar(pattern: string, start: number): Token {
  let i = start + 1;

  if (pattern[i + 1] === '/') {
    i += 1;
  }

  const suffix = pattern.slice(i + 1);
  const literalSuffix = i === 1 && !/[*?\\[\]]/.test(suffix);

  const text =
    i === pattern.length - 1 || (literalSuffix && pattern[2] !== '/') ? '.*' : '(?:.*/)?';

  return { text, last: i };
}

function escaped(pattern: string, start: number): Token {
  const i = start + 1;

  if (i === pattern.length || /[a-z0-9]/i.test(pattern[i])) {
    throw new Error('invalid Docker ignore escape');
  }

  return { text: pattern[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), last: i };
}

function characterClass(pattern: string, start: number): Token {
  const end = pattern.indexOf(']', start + 1);
  const content = pattern.slice(start + 1, end);

  // Simple Go character classes have the same grammar here. Escaped or nested classes
  // need a Go parser; refuse sharing rather than treating them as different patterns.
  if (end === -1 || !content || /[\\[]/.test(content)) {
    throw new Error('unsupported Docker ignore character class');
  }

  return { text: pattern.slice(start, end + 1), last: end };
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

// Whether a later ! rule may include something under or at this path.
function includesChild(rules: IgnoreRule[], path: string): boolean {
  return rules.some((rule) => isIncludedChildRule(rule, path));
}

function isIncludedChildRule(rule: IgnoreRule, path: string): boolean {
  const rulePrefix = rule.pattern.split(/[*?\\[\]]/)[0];

  return rule.include && (rulePrefix.startsWith(`${path}/`) || path.startsWith(rulePrefix));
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

// Remote and additional contexts need their own immutable identity. Without one, build.
function needsOwnIdentity(build: Record<string, unknown>, declaredFolder: string): boolean {
  return !!(
    /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(declaredFolder) ||
    (build.additional_contexts && Object.keys(build.additional_contexts).length) ||
    (build.args && Object.values(build.args).some((value) => value === null)) ||
    (build.secrets && Object.keys(build.secrets).length) ||
    (build.ssh && Object.keys(build.ssh).length)
  );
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
