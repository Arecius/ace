import type { Manifest } from '@/projects/schemas.ts';

// `{name}` in a project variable's value; anything else is kept as written.
const placeholderPattern = /\{([^{}]*)\}/g;

export type PlaceholderValues = {
  namespace: string;
  workspace: string;
  project: string;
  // Host port by port key.
  ports: Record<string, string>;
  // URL by endpoint key.
  urls: Record<string, string>;
  // Hostname by endpoint key (domain hostname, or 127.0.0.1 when no domain is declared).
  hosts?: Record<string, string>;
};

// Whether a value's braces are all placeholders this manifest can fill.
export function placeholdersKnown(manifest: Manifest, value: string): boolean {
  const names = [...value.matchAll(placeholderPattern)].map((match) => match[1]);
  const leftover = value.replace(placeholderPattern, '');

  if (leftover.includes('{') || leftover.includes('}')) {
    return false;
  }

  return names.every((name) => {
    if (['namespace', 'workspace', 'project'].includes(name)) {
      return true;
    }

    const [kind, key] = name.split(/\.(.*)/s);

    if (kind === 'port') {
      return key in manifest.ports;
    }

    return (kind === 'url' || kind === 'host') && key in manifest.endpoints;
  });
}

function fill(value: string, values: PlaceholderValues): string {
  return value.replace(placeholderPattern, (_, name: string) => {
    const [kind, key] = name.split(/\.(.*)/s);

    if (kind === 'port') {
      return values.ports[key];
    }

    if (kind === 'url') {
      return values.urls[key];
    }

    if (kind === 'host') {
      return values.hosts?.[key] ?? '';
    }

    return values[name as 'namespace' | 'workspace' | 'project'];
  });
}

// The project's own variables with their placeholders filled; validation has already refused
// unknown placeholders.
export function resolveVariables(
  variables: Record<string, string>,
  values: PlaceholderValues,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [name, fill(value, values)]),
  );
}
