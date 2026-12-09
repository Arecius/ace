import { isAbsolute, normalize } from '@std/path';
import { parse } from '@std/yaml';

// What Ace reads from a Compose file as written, before Compose renders it: `ace init` needs the
// text the user wrote (a hardcoded port, the line it sits on), and a new workspace needs the
// environment files to copy before Compose can run there.

// The names Compose itself looks for, in the order it tries them.
export const composeFileNames = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
];

export type HostPort =
  | { port: number }
  // `${NAME}`, `${NAME:-3000}` or `$NAME`, with the text as written.
  | { variable: string; fallback: number | null; text: string };

// A port a service publishes, as the file writes it.
export type PublishedPort = {
  file: string;
  service: string;
  target: number;
  protocol: 'tcp' | 'udp';
  hostIp: string | null;
  // Null when Docker picks the host port.
  published: HostPort | null;
  // The short form's string, or the long form's own fields.
  form: { short: string } | { long: { published: string | null; hostIp: string | null } };
};

export type ComposeService = {
  name: string;
  profiles: string[];
  ports: PublishedPort[];
  // Ports written in a form Ace cannot declare (ranges, another protocol), as written.
  unsupportedPorts: string[];
  environmentFiles: string[];
  // The file that sets `container_name`, when one does.
  containerName: string | null;
};

export type ComposeVolume = { name: string; external: boolean };

export type ComposeContents = {
  services: ComposeService[];
  volumes: ComposeVolume[];
  // Whether a file has a top-level `include`, whose files are not read here.
  includes: boolean;
};

type Source = { file: string; parsed: unknown };

// The Docker volume a plain `docker compose` run in the folder made for each declared volume:
// `<project>_<volume>`, or the volume's own `name`. Null where a name takes a variable, which is
// not expanded here. `projectName` is COMPOSE_PROJECT_NAME, which wins over the file's `name`.
export function plainVolumeNames(
  sources: Source[],
  { folderName, projectName }: { folderName: string; projectName?: string },
): Map<string, string | null> {
  const parsed = sources.map((source) => source.parsed).filter(isRecord);
  const fileName = parsed.map(({ name }) => name).findLast((name) => typeof name === 'string');

  const folder = folderName
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[_-]+/, '');

  const project = literal(projectName || fileName || folder);
  const names = new Map<string, string | null>();

  for (const { volumes } of parsed) {
    for (const [volume, value] of Object.entries(isRecord(volumes) ? volumes : {})) {
      const own = isRecord(value) ? value.name : undefined;

      if (typeof own === 'string') {
        names.set(volume, literal(own));
      } else if (!names.has(volume)) {
        names.set(volume, project && `${project}_${volume}`);
      }
    }
  }

  return names;
}

function literal(name: unknown): string | null {
  return typeof name === 'string' && name && !name.includes('$') ? name : null;
}

// A file's text as the reader takes it; `parsed` is null when the text is not YAML.
export function composeSource(file: string, text: string): Source {
  try {
    return { file, parsed: parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { file, parsed: null };
    }

    throw error;
  }
}

export function hasServices({ parsed }: Source): boolean {
  return isRecord(parsed) && isRecord(parsed.services);
}

// The services `ace up` starts: those no profile hides, those of an enabled profile and those
// asked for by name.
export function activeServices(
  contents: ComposeContents,
  enabled: { profiles?: string[]; services?: string[] } = {},
): ComposeService[] {
  const { profiles = [], services = [] } = enabled;

  return contents.services.filter(
    (service) =>
      !service.profiles.length ||
      services.includes(service.name) ||
      service.profiles.some((profile) => profiles.includes(profile)),
  );
}

// The environment files the started services read, relative to the project directory: Compose's own
// `.env` and each `env_file`. A path that leaves that folder is not one a workspace can copy.
export function environmentCandidates(
  contents: ComposeContents,
  enabled: { profiles?: string[]; services?: string[] } = {},
): string[] {
  const files = [
    '.env',
    ...activeServices(contents, enabled).flatMap((service) => service.environmentFiles),
  ];

  return [...new Set(files.map((file) => normalize(file)))].filter(
    (file) => !isAbsolute(file) && !file.startsWith('..'),
  );
}

// The files Compose would pick in a folder holding `present`: the first default name, and the
// override file that goes with it. The other default names are reported, not read.
export function pickComposeFiles(present: string[]): { files: string[]; ignored: string[] } {
  const found = composeFileNames.filter((name) => present.includes(name));

  if (!found.length) {
    return { files: [], ignored: [] };
  }

  const [chosen, ...ignored] = found;
  const stem = chosen.replace(/\.ya?ml$/, '');

  const override = [`${stem}.override.yaml`, `${stem}.override.yml`].find((name) =>
    present.includes(name),
  );

  return { files: override ? [chosen, override] : [chosen], ignored };
}

// The services and volumes of the files, merged the way Compose merges an override: a later file
// adds ports and environment files to a service and replaces its profiles. A file may declare no
// service. Null when a file is not a mapping, or its `services` is not one.
export function readCompose(sources: Source[]): ComposeContents | null {
  const services = new Map<string, ComposeService>();
  const volumes = new Map<string, ComposeVolume>();
  let includes = false;

  for (const { file, parsed } of sources) {
    const declared = isRecord(parsed) ? (parsed.services ?? {}) : null;

    if (!isRecord(parsed) || !isRecord(declared)) {
      return null;
    }

    includes ||= parsed.include !== undefined;

    for (const [name, value] of Object.entries(declared)) {
      const definition = isRecord(value) ? value : {};
      const service = services.get(name) ?? emptyService(name);

      mergeService(service, definition, file);
      services.set(name, service);
    }

    for (const [name, value] of Object.entries(isRecord(parsed.volumes) ? parsed.volumes : {})) {
      volumes.set(name, { name, external: isRecord(value) && Boolean(value.external) });
    }
  }

  return { services: [...services.values()], volumes: [...volumes.values()], includes };
}

function emptyService(name: string): ComposeService {
  return {
    name,
    profiles: [],
    ports: [],
    unsupportedPorts: [],
    environmentFiles: [],
    containerName: null,
  };
}

function mergeService(
  service: ComposeService,
  definition: Record<string, unknown>,
  file: string,
): void {
  if (Array.isArray(definition.profiles)) {
    Object.assign(service, { profiles: definition.profiles.map(String) });
  }

  if (definition.container_name !== undefined) {
    Object.assign(service, { containerName: file });
  }

  for (const entry of Array.isArray(definition.ports) ? definition.ports : []) {
    const port = readPort(file, service.name, entry);

    if (port) {
      service.ports.push(port);
    } else {
      service.unsupportedPorts.push(typeof entry === 'object' ? JSON.stringify(entry) : `${entry}`);
    }
  }

  service.environmentFiles.push(...environmentFilesOf(definition.env_file));
}

// `env_file` as a path, a list of paths, or a list of `{ path, required }`.
function environmentFilesOf(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : [value];

  return entries.flatMap((entry) => {
    const path = isRecord(entry) ? entry.path : entry;

    return typeof path === 'string' && path ? [normalize(path)] : [];
  });
}

// A port in either form, or null when Ace cannot declare it.
export function readPort(file: string, service: string, entry: unknown): PublishedPort | null {
  if (typeof entry === 'string' || typeof entry === 'number') {
    return readShortPort(file, service, String(entry));
  }

  return isRecord(entry) ? readLongPort(file, service, entry) : null;
}

// `[[host_ip:]published:]target[/protocol]`, where the host IP may be `[ipv6]` and the published
// port a variable whose default holds a colon.
function readShortPort(file: string, service: string, written: string): PublishedPort | null {
  const masked = written.replace(/\$\{[^}]*\}/g, (variable) => variable.replaceAll(':', '\u0001'));
  const [address, protocol = 'tcp', ...extra] = masked.split('/');

  if (extra.length || (protocol !== 'tcp' && protocol !== 'udp')) {
    return null;
  }

  const bracketed = address.match(/^(\[[^\]]+\]):(.*)$/);
  const parts = bracketed ? [bracketed[1], ...bracketed[2].split(':')] : address.split(':');
  const restored = parts.map((part) => part.replaceAll('\u0001', ':'));

  if (restored.length > 3 || !/^\d+$/.test(restored[restored.length - 1])) {
    return null;
  }

  const target = Number(restored[restored.length - 1]);
  const hostIp = restored.length === 3 ? restored[0] : null;
  const publishedText = restored.length >= 2 ? restored[restored.length - 2] : '';
  const published = publishedText ? hostPort(publishedText) : null;

  if (publishedText && !published) {
    return null;
  }

  return { file, service, target, protocol, hostIp, published, form: { short: written } };
}

function readLongPort(
  file: string,
  service: string,
  entry: Record<string, unknown>,
): PublishedPort | null {
  const { target, published, host_ip: hostIp, protocol = 'tcp' } = entry;
  const publishedText = published === undefined ? null : String(published);
  const port = publishedText === null ? null : hostPort(publishedText);

  if (!/^\d+$/.test(String(target)) || (protocol !== 'tcp' && protocol !== 'udp')) {
    return null;
  }

  if (publishedText !== null && !port) {
    return null;
  }

  const hostIpText = typeof hostIp === 'string' ? hostIp : null;

  return {
    file,
    service,
    target: Number(target),
    protocol,
    hostIp: hostIpText,
    published: port,
    form: { long: { published: publishedText, hostIp: hostIpText } },
  };
}

const variablePort = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-(\d+))?\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/;

// A host port as written: a number or a variable. A range is not one Ace can reserve.
function hostPort(text: string): HostPort | null {
  if (/^\d+$/.test(text)) {
    return { port: Number(text) };
  }

  const variable = text.match(variablePort);

  if (!variable) {
    return null;
  }

  const [, braced, fallback, bare] = variable;

  return { variable: braced ?? bare, fallback: fallback ? Number(fallback) : null, text };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
