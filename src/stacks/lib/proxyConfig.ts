import { z } from 'zod';
import type { Inspection } from '@/infrastructure/docker.ts';
import { dnsLabel } from '@/projects/lib/domain.ts';
import type { ResolvedEndpointInfo } from '@/stacks/lib/endpointUrls.ts';

export const proxyProject = 'ace-proxy';

export const proxyContainer = 'ace-proxy';

export const proxyDataVolume = 'ace-proxy-data';

export const proxyRouteLabel = 'ace.proxy.routes';

export const proxyManagedLabel = 'ace.proxy';

export const proxyImage = 'caddy:2.11.4-alpine';

export const proxyRootCertContainerPath = '/data/caddy/pki/authorities/local/root.crt';

export type ProxyRoute = {
  composeProject: string;
  project: string;
  workspace: string;
  endpoint: string;
  service: string;
  alias: string;
  // The full Docker network of the routed service the alias lives on and the proxy joins.
  network: string;
  target: number;
  host: string;
  wildcard: boolean;
  tls: boolean;
  path: string;
};

// A route as the manifest declares it, before the model says which network it is reached on.
export type DeclaredRoute = Omit<ProxyRoute, 'network'>;

const oneOffLabel = 'com.docker.compose.oneoff';

const RouteLabelEntrySchema = z.strictObject({
  project: z.string().min(1),
  workspace: z.string().min(1),
  endpoint: z.string().min(1),
  service: z.string().min(1),
  alias: z.string().min(1),
  network: z.string().min(1),
  target: z.number().int().min(1).max(65535),
  host: z.string().min(1),
  wildcard: z.boolean(),
  tls: z.boolean(),
  path: z.string().startsWith('/'),
});

const RouteLabelSchema = z.array(RouteLabelEntrySchema);

export type RouteConflict = { host: string; stacks: string[] };

// A polynomial hash of a text modulo the prime 2^61 - 1, as 16 hex digits: synchronous, the same
// on every run and machine, and two texts that differ in a single character never share it.
function textHash(text: string): string {
  const prime = 2n ** 61n - 1n;
  let hash = 1n;

  for (const byte of new TextEncoder().encode(text)) {
    hash = (hash * 0x100000001b3n + BigInt(byte) + 1n) % prime;
  }

  return hash.toString(16).padStart(16, '0');
}

const aliasHashLength = 16;

// Unique DNS alias for one service of one workspace stack: `ace-<readable slug>-<hash>`. The hash
// covers the whole compose project and service, so long names that the slug cuts and names that
// differ only in characters a DNS label cannot hold (`web_api`, `web-api`) stay distinct. At most
// 63 characters.
export function edgeAlias(composeProject: string, service: string): string {
  const withoutPrefix = composeProject.replace(/^ace-/, '');
  const hash = textHash(`${composeProject}\0${service}`);
  const room = 63 - 'ace-'.length - '-'.length - aliasHashLength;
  const slug = dnsLabel(`${withoutPrefix}-${service}`).slice(0, room).replace(/-+$/g, '');

  return slug ? `ace-${slug}-${hash}` : `ace-${hash}`;
}

// Proxied routes declared by a derived stack context.
export function proxyRoutesOfContext(context: {
  composeProject: string;
  workspaceName: string;
  manifest: { project: { id: string } };
  endpoints?: ResolvedEndpointInfo[];
}): DeclaredRoute[] {
  const { composeProject, workspaceName, manifest, endpoints = [] } = context;

  return endpoints
    .filter((endpoint) => endpoint.proxy)
    .map((endpoint) => ({
      composeProject,
      project: manifest.project.id,
      workspace: workspaceName,
      endpoint: endpoint.key,
      service: endpoint.service,
      alias: edgeAlias(composeProject, endpoint.service),
      target: endpoint.target,
      host: endpoint.host,
      wildcard: endpoint.wildcard,
      tls: endpoint.tls,
      path: endpoint.path,
    }));
}

export function encodeServiceRoutes(routes: ProxyRoute[]): string {
  const payload = routes.map((route) => ({
    project: route.project,
    workspace: route.workspace,
    endpoint: route.endpoint,
    service: route.service,
    alias: route.alias,
    network: route.network,
    target: route.target,
    host: route.host,
    wildcard: route.wildcard,
    tls: route.tls,
    path: route.path,
  }));

  return JSON.stringify(payload);
}

// Reads active proxy routes from running containers carrying the `ace.proxy.routes` label. A task
// container (`compose run`) is not a service and is left out, and replicas of one service carry
// the same label, so each route of a stack comes out once.
export function decodeContainerRoutes(containers: Inspection[]): ProxyRoute[] {
  const routes = new Map<string, ProxyRoute>();

  for (const container of containers) {
    const labels = container.Config?.Labels ?? {};
    const raw = labels[proxyRouteLabel];
    const composeProject = labels['com.docker.compose.project'] ?? '';
    const oneOff = labels[oneOffLabel]?.toLowerCase() === 'true';

    if (container.State?.Status === 'running' && raw && composeProject && !oneOff) {
      for (const route of parseRouteLabel(raw, composeProject)) {
        const key = `${route.composeProject}\0${route.endpoint}`;

        if (!routes.has(key)) {
          routes.set(key, route);
        }
      }
    }
  }

  return [...routes.values()].sort(byRouteOrder);
}

function parseRouteLabel(raw: string, composeProject: string): ProxyRoute[] {
  try {
    const parsed = RouteLabelSchema.safeParse(JSON.parse(raw));

    return parsed.success ? parsed.data.map((entry) => ({ ...entry, composeProject })) : [];
  } catch {
    return [];
  }
}

function byRouteOrder(left: ProxyRoute, right: ProxyRoute): number {
  return (
    left.host.localeCompare(right.host) ||
    left.composeProject.localeCompare(right.composeProject) ||
    left.endpoint.localeCompare(right.endpoint)
  );
}

// Finds any site address (`host` or `*.host`) claimed by more than one route.
export function findRouteConflicts(routes: ProxyRoute[]): RouteConflict[] {
  const owners = new Map<string, Set<string>>();

  for (const route of routes) {
    for (const address of routeAddresses(route)) {
      const stacks = owners.get(address) ?? new Set<string>();
      stacks.add(route.composeProject);
      owners.set(address, stacks);
    }
  }

  const conflicts: RouteConflict[] = [];

  for (const [host, stacks] of [...owners].sort(([a], [b]) => a.localeCompare(b))) {
    if (stacks.size > 1) {
      conflicts.push({ host, stacks: [...stacks].sort() });
    }
  }

  return conflicts;
}

// The routes none of whose site addresses is in conflict: the ones that can be served.
export function routesOutsideConflicts(
  routes: ProxyRoute[],
  conflicts: RouteConflict[],
): ProxyRoute[] {
  const contested = new Set(conflicts.map(({ host }) => host));

  return routes.filter((route) => !routeAddresses(route).some((address) => contested.has(address)));
}

function routeAddresses(route: ProxyRoute): string[] {
  return route.wildcard ? [route.host, `*.${route.host}`] : [route.host];
}

// Renders a deterministic Caddyfile for all active routed endpoints, as `caddy fmt` writes it:
// blocks one blank line apart and a single newline at the end.
export function renderCaddyfile(routes: ProxyRoute[]): string {
  const ordered = [...routes].sort(byRouteOrder);
  const header = '# Generated by Ace from running stacks. Do not edit by hand.';

  return `${[header, ...ordered.map(renderSiteBlock)].join('\n\n')}\n`;
}

function renderSiteBlock(route: ProxyRoute): string {
  const scheme = route.tls ? 'https://' : 'http://';

  const addresses = route.wildcard
    ? [`${scheme}${route.host}`, `${scheme}*.${route.host}`]
    : [`${scheme}${route.host}`];

  return [
    `${addresses.join(', ')} {`,
    ...(route.tls ? ['\ttls internal'] : []),
    `\treverse_proxy http://${route.alias}:${route.target}`,
    '}',
  ].join('\n');
}
