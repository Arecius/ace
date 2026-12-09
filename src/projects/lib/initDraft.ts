import type { Notice, NoticeSink } from '@/core/notice.ts';
import {
  activeServices,
  type ComposeContents,
  type ComposeService,
  type PublishedPort,
} from './composeFile.ts';
import {
  type ComposeEdit,
  composeEdits,
  type DeclaredPort,
  keepsVariable,
} from './composeEdits.ts';

export type { ComposeEdit };

// Which volumes a new workspace gets a copy of: every one that can be, or those named.
export type SeedChoice = 'all' | string[];

export type DraftVolume = {
  name: string;
  scope: 'workspace' | 'external';
  seeded: boolean;
};

// The volumes a new workspace can get a copy of: its own, never an external one.
export function seedableVolumes<V extends DraftVolume>(volumes: V[]): V[] {
  return volumes.filter(({ scope }) => scope === 'workspace');
}

// The ace.yaml `ace init` writes for a Compose project, and the Compose edits it asks for.

export type DraftInput = {
  folderName: string;
  composeFiles: string[];
  ignoredComposeFiles: string[];
  // The text of each Compose file, by name.
  texts: Record<string, string>;
  contents: ComposeContents;
  // Whether the folder is in a Git repository. Ace then needs nothing declared: a named workspace
  // is a worktree of the repository, with the project's environment files copied.
  inRepository: boolean;
  // The environment files that are there and Git neither tracks nor ignores.
  unignored: string[];
  // Absent when nobody chose: nothing is seeded, and a note says so.
  seed?: SeedChoice;
};

export type InitDraft = {
  projectId: string;
  manifest: Record<string, unknown>;
  text: string;
  edits: ComposeEdit[];
  volumes: DraftVolume[];
  // What a person should know about the draft, as notices: their words are the command line's.
  notes: Notice[];
};

// Targets that usually serve HTTP, and those of them that serve HTTPS.
const httpTargets = new Set([80, 443, 3000, 4000, 4200, 5000, 5173, 8000, 8025, 8080, 8443, 8888]);
const httpsTargets = new Set([443, 8443]);

// `project.id` from a folder name: lower case, digits and `-`, starting with a letter, 40 at most.
export function projectIdOf(folderName: string): string {
  const id = folderName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, 40)
    .replace(/-+/g, '-')
    .replace(/-+$/, '');

  return id || 'project';
}

export function draftManifest(input: DraftInput): InitDraft {
  const { folderName, composeFiles, contents } = input;
  const projectId = projectIdOf(folderName);
  const services = activeServices(contents);
  const ports = declarePorts(services);
  const endpoints = declareEndpoints(ports);
  const endpointKeys = Object.keys(endpoints);
  const edits = composeEdits(input.texts, services, ports);
  const volumes = draftVolumes(contents, input.seed);

  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    project: { id: projectId },
    compose: { files: composeFiles },
    defaults: {
      services: services.map(({ name }) => name),
      ...(endpointKeys.length === 1 ? { endpoint: endpointKeys[0] } : {}),
    },
    ...volumesSection(volumes),
    ...(ports.length ? { ports: Object.fromEntries(ports.map(portEntry)) } : {}),
    ...(endpointKeys.length ? { endpoints } : {}),
  };

  return {
    projectId,
    manifest,
    text: manifestText(manifest),
    edits,
    volumes,
    notes: notesOf(input, services, endpointKeys),
  };
}

function draftVolumes(contents: ComposeContents, seed: SeedChoice = []): DraftVolume[] {
  return contents.volumes.map(({ name, external }) => ({
    name,
    scope: external ? 'external' : 'workspace',
    seeded: !external && (seed === 'all' || seed.includes(name)),
  }));
}

function volumesSection(volumes: DraftVolume[]): Record<string, unknown> {
  if (!volumes.length) {
    return {};
  }

  const entries = volumes.map(({ name, scope, seeded }) => [
    name,
    { scope, ...(seeded ? { seed: 'default' } : {}) },
  ]);

  return { resources: { volumes: Object.fromEntries(entries) } };
}

// One port per published host port of the started services. A service with one port names it;
// one with several names each `<service>-<target>`.
function declarePorts(services: ComposeService[]): DeclaredPort[] {
  const declared: DeclaredPort[] = [];
  const variables = new Set<string>();

  for (const service of services) {
    const seen = new Set<string>();

    const unique = service.ports.filter(({ target, protocol }) => {
      const identity = `${target}/${protocol}`;
      const first = !seen.has(identity);

      seen.add(identity);

      return first;
    });

    for (const port of unique) {
      const suffix = port.protocol === 'udp' ? `-${port.target}-udp` : `-${port.target}`;
      const key = unique.length === 1 ? service.name : `${service.name}${suffix}`;
      const variable = uniqueVariable(variableOf(port, key), variables);

      declared.push({
        key,
        port,
        variable,
        preferred: preferredOf(port),
        ready: port.hostIp === '127.0.0.1' && keepsVariable(port),
      });
    }
  }

  return declared;
}

function variableOf(port: PublishedPort, key: string): string {
  const { published } = port;

  if (published && 'variable' in published && keepsVariable(port)) {
    return published.variable;
  }

  return `ACE_PORT_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function uniqueVariable(variable: string, taken: Set<string>): string {
  let candidate = variable;

  for (let count = 2; taken.has(candidate); count += 1) {
    candidate = `${variable}_${count}`;
  }

  taken.add(candidate);

  return candidate;
}

// The host port in use today, when Ace may prefer it (1024 and above).
function preferredOf({ published }: PublishedPort): number | null {
  const port = published && ('port' in published ? published.port : published.fallback);

  return port && port >= 1024 && port <= 65535 ? port : null;
}

function portEntry({ key, port, variable, preferred }: DeclaredPort): [string, unknown] {
  return [
    key,
    {
      service: port.service,
      target: port.target,
      variable,
      ...(port.protocol === 'udp' ? { protocol: 'udp' } : {}),
      ...(preferred ? { preferred } : {}),
    },
  ];
}

// An endpoint for each TCP port whose target usually serves HTTP.
function declareEndpoints(ports: DeclaredPort[]): Record<string, unknown> {
  const http = ports.filter(({ port }) => port.protocol === 'tcp' && httpTargets.has(port.target));

  return Object.fromEntries(
    http.map(({ key, port }) => [
      endpointKey(key),
      {
        service: port.service,
        port: key,
        ...(httpsTargets.has(port.target) ? { scheme: 'https' } : {}),
      },
    ]),
  );
}

function endpointKey(portKey: string): string {
  const key = portKey.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');

  return /^[a-z]/.test(key) ? key : `endpoint-${key}`;
}

function notesOf(input: DraftInput, services: ComposeService[], endpointKeys: string[]): Notice[] {
  const notes: Notice[] = [];

  sayNotes({ input, services, endpointKeys }, (note) => notes.push(note));

  return notes;
}

function sayNotes(
  draft: { input: DraftInput; services: ComposeService[]; endpointKeys: string[] },
  notice: NoticeSink,
): void {
  const { input, services, endpointKeys } = draft;
  const { ignoredComposeFiles, composeFiles, contents, inRepository, unignored } = input;
  const hidden = contents.services.filter(({ profiles }) => profiles.length > 0);

  if (ignoredComposeFiles.length) {
    notice({ id: 'init_compose_files_ignored', files: ignoredComposeFiles });
  }

  if (contents.includes) {
    notice({ id: 'init_compose_include_unread' });
  }

  if (hidden.length) {
    notice({ id: 'init_services_with_profiles', services: hidden.map(({ name }) => name) });
  }

  for (const { name, unsupportedPorts } of services) {
    for (const port of unsupportedPorts) {
      notice({ id: 'init_port_unsupported', service: name, port });
    }
  }

  if (endpointKeys.length > 1) {
    notice({ id: 'init_endpoint_unchosen', endpoints: endpointKeys });
  }

  const seedable = contents.volumes.filter(({ external }) => !external);

  if (input.seed === undefined && seedable.length) {
    notice({ id: 'init_volumes_not_seeded', volumes: seedable.map(({ name }) => name) });
  }

  if (!inRepository) {
    notice({ id: 'init_repository_missing' });

    return;
  }

  if (unignored.length) {
    notice({ id: 'init_environment_file_unignored', files: unignored });
  }

  notice({ id: 'init_commit_needed', files: composeFiles });
}

// The manifest as YAML: a block per section, and each entry of a keyed list on one line.
export function manifestText(manifest: Record<string, unknown>): string {
  return `${Object.entries(manifest)
    .flatMap(([key, value]) => blockLines(key, value, ''))
    .join('\n')}\n`;
}

// Sections whose entries each fit on one line.
const flowEntries = new Set(['ports', 'endpoints', 'volumes']);

function blockLines(key: string, value: unknown, indent: string): string[] {
  if (Array.isArray(value)) {
    return value.every((item) => typeof item !== 'object')
      ? [`${indent}${scalar(key)}: [${value.map(scalar).join(', ')}]`]
      : [`${indent}${scalar(key)}:`, ...value.map((item) => `${indent}  - ${flow(item)}`)];
  }

  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);

    const nested = flowEntries.has(key)
      ? entries.map(([name, item]) => `${indent}  ${scalar(name)}: ${flow(item)}`)
      : entries.flatMap(([name, item]) => blockLines(name, item, `${indent}  `));

    return [`${indent}${scalar(key)}:`, ...nested];
  }

  return [`${indent}${scalar(key)}: ${scalar(value)}`];
}

function flow(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).map(([name, item]) => `${scalar(name)}: ${flow(item)}`);

    return `{ ${entries.join(', ')} }`;
  }

  return scalar(value);
}

// A value YAML reads back as written: plain when it can be, else a double-quoted string.
function scalar(value: unknown): string {
  if (typeof value !== 'string') {
    return String(value);
  }

  const plain =
    /^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/.test(value) &&
    !/^[-+]?[0-9._]*[0-9][0-9._]*$/.test(value) &&
    !/^(true|false|null|yes|no|on|off|y|n|~)$/i.test(value);

  return plain ? value : JSON.stringify(value);
}
