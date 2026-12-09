import type { Manifest } from '@/projects/schemas.ts';

// `{name}` inside an endpoint domain's host pattern.
const placeholderPattern = /\{([^{}]*)\}/g;
const allowedPlaceholders = new Set(['base', 'project', 'workspace', 'endpoint']);

// Strict lowercase multi-label DNS hostname (at least two labels, each 1..63 chars, total <= 253).
const dnsHostnamePattern =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type NormalizedEndpointDomain = {
  host?: string;
  wildcard: boolean;
  tls: boolean;
  proxy: boolean;
};

export type EndpointDomainConfig = Manifest['endpoints'][string]['domain'];

// Converts any identifier into a valid DNS label (lowercase alphanumeric and hyphens, <= 63 chars).
export function dnsLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
}

// The 2-label base domain for a workspace: `<project>.localhost` for `default`, and
// `<project>-<workspace>.localhost` for named workspaces. Two labels keep cookies isolated across
// workspaces (`.localhost` is a top-level domain) and satisfy frameworks assuming tld_length = 1.
export function workspaceBaseDomain(projectId: string, workspaceName: string): string {
  const label =
    workspaceName === 'default' ? dnsLabel(projectId) : dnsLabel(`${projectId}-${workspaceName}`);

  return `${label}.localhost`;
}

export function normalizeEndpointDomain(
  domain: EndpointDomainConfig,
): NormalizedEndpointDomain | null {
  if (domain === undefined || domain === false) {
    return null;
  }

  if (domain === true) {
    return { wildcard: false, tls: true, proxy: true };
  }

  if (typeof domain === 'string') {
    return { host: domain, wildcard: false, tls: true, proxy: true };
  }

  const proxy = domain.proxy ?? true;

  return {
    host: domain.host,
    wildcard: domain.wildcard ?? false,
    tls: domain.tls ?? proxy,
    proxy,
  };
}

// Whether a domain's host template uses only known placeholders with balanced braces.
export function domainPlaceholdersKnown(template: string): boolean {
  const names = [...template.matchAll(placeholderPattern)].map((match) => match[1]);
  const leftover = template.replace(placeholderPattern, '');

  if (leftover.includes('{') || leftover.includes('}')) {
    return false;
  }

  return names.every((name) => allowedPlaceholders.has(name));
}

export function validHostname(hostname: string): boolean {
  return hostname.length <= 253 && dnsHostnamePattern.test(hostname);
}

// Resolves an endpoint's domain hostname for a workspace, or null when the endpoint uses direct
// loopback without a domain.
export function resolveEndpointHost(
  manifest: Manifest,
  key: string,
  workspaceName: string,
): string | null {
  const endpoint = manifest.endpoints[key];
  const domain = normalizeEndpointDomain(endpoint?.domain);

  if (!domain) {
    return null;
  }

  const base = workspaceBaseDomain(manifest.project.id, workspaceName);
  const endpointLabel = dnsLabel(key);

  const template =
    domain.host ?? (manifest.defaults.endpoint === key ? '{base}' : '{endpoint}.{base}');

  const values: Record<string, string> = {
    base,
    project: dnsLabel(manifest.project.id),
    workspace: dnsLabel(workspaceName),
    endpoint: endpointLabel,
  };

  return template.replace(placeholderPattern, (_, name: string) => values[name] ?? '');
}

// Resolves the URL scheme an endpoint uses: proxied domains follow `tls`, direct endpoints follow
// `scheme` (default `http`).
export function resolveEndpointScheme(endpoint: Manifest['endpoints'][string]): 'http' | 'https' {
  const domain = normalizeEndpointDomain(endpoint.domain);

  if (domain?.proxy) {
    return domain.tls ? 'https' : 'http';
  }

  return endpoint.scheme ?? 'http';
}

// Whether an endpoint's domain configuration is internally valid and produces a valid DNS hostname.
export function endpointDomainValid(manifest: Manifest, key: string): boolean {
  const endpoint = manifest.endpoints[key];
  const raw = endpoint.domain;
  const domain = normalizeEndpointDomain(raw);

  if (!domain) {
    return true;
  }

  // `tls` terminates HTTPS in the shared proxy; direct-port endpoints use `scheme: https` instead.
  if (typeof raw === 'object' && !domain.proxy && raw.tls !== undefined) {
    return false;
  }

  // When proxied, an explicit `scheme` must not contradict `tls`.
  if (domain.proxy && endpoint.scheme !== undefined) {
    const expected = domain.tls ? 'https' : 'http';

    if (endpoint.scheme !== expected) {
      return false;
    }
  }

  if (domain.host !== undefined && !domainPlaceholdersKnown(domain.host)) {
    return false;
  }

  const defaultHost = resolveEndpointHost(manifest, key, 'default');
  const namedHost = resolveEndpointHost(manifest, key, 'workspace');

  return (
    defaultHost !== null &&
    namedHost !== null &&
    validHostname(defaultHost) &&
    validHostname(namedHost)
  );
}
