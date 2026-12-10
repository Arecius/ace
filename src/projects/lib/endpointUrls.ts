import { reject } from '@/core/operation.ts';
import {
  normalizeEndpointDomain,
  resolveEndpointHost,
  resolveEndpointScheme,
} from '@/projects/lib/domain.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { endpointHostVariableName, endpointVariableName } from '@/projects/lib/validation.ts';

export type ResolvedEndpointInfo = {
  key: string;
  service: string;
  portKey: string;
  target: number;
  hostPort: number;
  host: string;
  scheme: 'http' | 'https';
  path: string;
  url: string;
  hasDomain: boolean;
  wildcard: boolean;
  tls: boolean;
  proxy: boolean;
};

// Resolves every declared endpoint into its concrete host, URL, target port and proxy flags.
export function resolveEndpoints(
  manifest: Manifest,
  ports: { key: string; port: number }[],
  workspaceName = 'default',
): ResolvedEndpointInfo[] {
  const seenVariables = new Set<string>();
  const resolved: ResolvedEndpointInfo[] = [];

  for (const key of Object.keys(manifest.endpoints)) {
    const endpoint = manifest.endpoints[key];
    const portSpec = manifest.ports[endpoint.port];
    const bound = ports.find((entry) => entry.key === endpoint.port);

    if (!portSpec || !bound) {
      return reject('endpoint_unavailable');
    }

    const variable = endpointVariableName(key);

    // Colliding keys would silently overwrite each other.
    if (seenVariables.has(variable)) {
      return reject('endpoint_invalid');
    }

    seenVariables.add(variable);

    const domain = normalizeEndpointDomain(endpoint.domain);
    const domainHost = resolveEndpointHost(manifest, key, workspaceName);
    const host = domainHost ?? portSpec.host;
    const scheme = resolveEndpointScheme(endpoint);
    const origin = domain?.proxy ? `${scheme}://${host}` : `${scheme}://${host}:${bound.port}`;
    const url = new URL(endpoint.path, origin).href;

    resolved.push({
      key,
      service: endpoint.service,
      portKey: endpoint.port,
      target: portSpec.target,
      hostPort: bound.port,
      host,
      scheme,
      path: endpoint.path,
      url,
      hasDomain: domain !== null,
      wildcard: domain?.wildcard ?? false,
      tls: domain?.tls ?? false,
      proxy: domain?.proxy ?? false,
    });
  }

  return resolved;
}

export function endpointUrlVariables(
  manifest: Manifest,
  ports: { key: string; port: number }[],
  workspaceName = 'default',
): Record<string, string> {
  const endpoints = resolveEndpoints(manifest, ports, workspaceName);

  return Object.fromEntries(
    endpoints.map((endpoint) => [endpointVariableName(endpoint.key), endpoint.url]),
  );
}

// `ACE_HOST_<KEY>` is published for endpoints that declare a domain.
export function endpointHostVariables(endpoints: ResolvedEndpointInfo[]): Record<string, string> {
  return Object.fromEntries(
    endpoints
      .filter((endpoint) => endpoint.hasDomain)
      .map((endpoint) => [endpointHostVariableName(endpoint.key), endpoint.host]),
  );
}
