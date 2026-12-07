import type { ComposeService, PublishedPort } from './composeFile.ts';

// The edits `ace init` asks for in a Compose file: the exact line to change and what it becomes.

export type ComposeEdit = {
  file: string;
  service: string;
  // 1-based; null when the line could not be found, and `new` says what to write instead.
  line: number | null;
  old: string | null;
  // Null removes the line.
  new: string | null;
  reason: 'port' | 'container_name';
};

export type DeclaredPort = {
  key: string;
  port: PublishedPort;
  variable: string;
  preferred: number | null;
  // Whether the Compose file already publishes it through its variable on 127.0.0.1.
  ready: boolean;
};

// A variable the file already publishes through, when its name is one Ace accepts for a port.
export function keepsVariable({ published }: PublishedPort): boolean {
  if (!published || !('variable' in published)) {
    return false;
  }

  const { variable } = published;

  return (
    /^[A-Z_][A-Z0-9_]*$/.test(variable) &&
    (!variable.startsWith('ACE_') || /^ACE_PORT_[A-Z0-9_]+$/.test(variable))
  );
}

// The Compose lines Ace would refuse: a port not published through its variable on 127.0.0.1,
// and a `container_name`, which two copies of the stack cannot share.
export function composeEdits(
  texts: Record<string, string>,
  services: ComposeService[],
  ports: DeclaredPort[],
): ComposeEdit[] {
  const changedPorts = ports
    .filter(({ ready }) => !ready)
    .flatMap((declared) => portEdits(texts[declared.port.file] ?? '', declared));

  const containerNames = services.flatMap((service) =>
    service.containerName ? [containerNameEdit(texts[service.containerName] ?? '', service)] : [],
  );

  return [...changedPorts, ...containerNames].sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      (left.line ?? Number.MAX_SAFE_INTEGER) - (right.line ?? Number.MAX_SAFE_INTEGER),
  );
}

// The lines that publish the port through its variable on 127.0.0.1. A port fixed today keeps its
// number as the variable's default, so Compose run without Ace still publishes it there.
function portEdits(text: string, declared: DeclaredPort): ComposeEdit[] {
  const { port, variable } = declared;
  const { file, service, target, protocol, published, form } = port;
  const block = serviceBlock(text, service);
  const fallback = published && ('port' in published ? published.port : published.fallback);
  const keep = keepsVariable(port) && published && 'text' in published ? published.text : null;
  const hostPort = keep ?? (fallback ? `\${${variable}:-${fallback}}` : `\${${variable}}`);
  const short = `127.0.0.1:${hostPort}:${target}${protocol === 'udp' ? '/udp' : ''}`;
  const edit = { file, service, reason: 'port' as const };

  if ('short' in form) {
    const found = block && findLine(block, shortPattern(form.short));

    if (!found) {
      return [{ ...edit, line: null, old: null, new: `- '${short}'` }];
    }

    const [, prefix, quote, trailing] = found.match;
    const mark = quote || "'";

    return [{ ...edit, ...found.at, new: `${prefix}${mark}${short}${mark}${trailing}` }];
  }

  return longPortEdits(block, declared, hostPort).map((change) => ({ ...edit, ...change }));
}

type Change = Pick<ComposeEdit, 'line' | 'old' | 'new'>;

// The long form: its `published` and `host_ip` lines, or lines added under its `target`.
function longPortEdits(block: Block | null, declared: DeclaredPort, hostPort: string): Change[] {
  const { port } = declared;
  const { long } = port.form as { long: { published: string | null; hostIp: string | null } };

  const anchor =
    block &&
    findLine(
      block,
      long.published === null
        ? keyPattern('target', String(port.target))
        : keyPattern('published', long.published),
    );

  if (!anchor) {
    return [{ line: null, old: null, new: `- '127.0.0.1:${hostPort}:${port.target}'` }];
  }

  const [, prefix] = anchor.match;
  const indent = ' '.repeat(prefix.length);
  const publishedLine = `published: '${hostPort}'`;
  const hostLine = long.hostIp === null ? [`${indent}host_ip: 127.0.0.1`] : [];

  const first =
    long.published === null
      ? [anchor.at.old, `${indent}${publishedLine}`, ...hostLine]
      : [`${prefix}${publishedLine}`, ...hostLine];

  const changes: Change[] = [{ ...anchor.at, new: first.join('\n') }];
  const wrongHost = long.hostIp !== null && long.hostIp !== '127.0.0.1';
  const hostFound = wrongHost && findLine(block, keyPattern('host_ip', long.hostIp as string));

  if (hostFound) {
    changes.push({ ...hostFound.at, new: `${hostFound.match[1]}host_ip: 127.0.0.1` });
  }

  return changes;
}

function containerNameEdit(text: string, service: ComposeService): ComposeEdit {
  const block = serviceBlock(text, service.name);
  const found = block && findLine(block, /^(\s*)container_name:.*$/);
  const edit = { file: service.containerName as string, service: service.name };

  return found
    ? { ...edit, ...found.at, new: null, reason: 'container_name' }
    : { ...edit, line: null, old: null, new: null, reason: 'container_name' };
}

type Block = { lines: string[]; start: number; end: number };

// The lines of a service under the top-level `services` key, without the line naming it.
function serviceBlock(text: string, service: string): Block | null {
  const lines = text.split('\n');
  const services = lines.findIndex((line) => /^services:\s*(#.*)?$/.test(line));

  if (services === -1) {
    return null;
  }

  const name = new RegExp(`^(\\s+)(['"]?)${escaped(service)}\\2:\\s*(#.*)?$`);
  let start = -1;
  let indent = -1;

  for (let index = services + 1; index < lines.length; index += 1) {
    const line = lines[index];

    if (/^\S/.test(line)) {
      break;
    }

    const match = line.match(name);

    if (match && (indent === -1 || match[1].length === indent) && start === -1) {
      start = index;
      indent = match[1].length;
    } else if (start !== -1 && meaningful(line) && leading(line) <= indent) {
      return { lines, start: start + 1, end: index };
    }
  }

  return start === -1 ? null : { lines, start: start + 1, end: lines.length };
}

function findLine(
  block: Block,
  pattern: RegExp,
): { match: RegExpMatchArray; at: { line: number; old: string } } | null {
  for (let index = block.start; index < block.end; index += 1) {
    const match = block.lines[index].match(pattern);

    if (match) {
      return { match, at: { line: index + 1, old: block.lines[index] } };
    }
  }

  return null;
}

function shortPattern(written: string): RegExp {
  return new RegExp(`^(\\s*-\\s*)(['"]?)${escaped(written)}\\2(\\s*(?:#.*)?)$`);
}

function keyPattern(key: string, value: string): RegExp {
  return new RegExp(`^(\\s*(?:-\\s*)?)${key}:\\s*(['"]?)${escaped(value)}\\2\\s*(?:#.*)?$`);
}

function meaningful(line: string): boolean {
  return line.trim() !== '' && !line.trim().startsWith('#');
}

function leading(line: string): number {
  return line.length - line.trimStart().length;
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
