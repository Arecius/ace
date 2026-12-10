import { normalize } from '@std/path';

// Shared images are keyed by the resolved build settings, Dockerfile and the local context as
// Docker sees it: working files, modes, directories and symlink text, filtered by Docker's ignore
// rules. Git's index is not a context inventory (and captured Git listings can be truncated).
// Unsupported or unreadable inputs are built without a shared tag, never reused.

export const hashLength = 32;

export async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function canonical(value: unknown): unknown {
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

export type IgnoreRule = { include: boolean; pattern: string; match: RegExp };

// Docker uses Go filepath patterns, plus **, rooted at the context. A rule also applies to a
// path's parents; later ! rules can include children of an excluded directory.
export function ignoreRules(text: string): IgnoreRule[] {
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

export function ignored(path: string, rules: IgnoreRule[]): boolean {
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

// Whether a later ! rule may include something under or at this path.
export function includesChild(rules: IgnoreRule[], path: string): boolean {
  return rules.some((rule) => isIncludedChildRule(rule, path));
}

function isIncludedChildRule(rule: IgnoreRule, path: string): boolean {
  const rulePrefix = rule.pattern.split(/[*?\\[\]]/)[0];

  return rule.include && (rulePrefix.startsWith(`${path}/`) || path.startsWith(rulePrefix));
}

// Remote and additional contexts need their own immutable identity. Without one, build.
export function needsOwnIdentity(build: Record<string, unknown>, declaredFolder: string): boolean {
  return !!(
    /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(declaredFolder) ||
    (build.additional_contexts && Object.keys(build.additional_contexts).length) ||
    (build.args && Object.values(build.args).some((value) => value === null)) ||
    (build.secrets && Object.keys(build.secrets).length) ||
    (build.ssh && Object.keys(build.ssh).length)
  );
}
