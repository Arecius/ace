import { join } from '@std/path';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import {
  encodeServiceRoutes,
  proxyRouteLabel,
  proxyRoutesOfContext,
  type DeclaredRoute,
} from '@/stacks/lib/proxyConfig.ts';

type ProxyMountsRequest = {
  context: DerivedContext;
  model: ComposeModel;
};

// The Compose override file Ace writes into `.ace/` when a stack has proxy-routed endpoints.
export function proxyMountsFile(workspaceRoot: string): string {
  return join(workspaceRoot, '.ace', 'proxy-routes.json');
}

// The Compose override that gives each routed service its unique alias on one of its own networks
// and attaches its `ace.proxy.routes` label; null when no endpoint is proxied. The proxy joins
// that network when it syncs; no network is shared between stacks.
export function proxyMountsOverride(request: ProxyMountsRequest) {
  const { context, model } = request;
  const declared = proxyRoutesOfContext(context);

  if (!declared.length) {
    return null;
  }

  const services = Object.fromEntries(
    Object.entries(groupByService(declared)).map(([service, entries]) => [
      service,
      serviceOverride({ context, model, service, entries }),
    ]),
  );

  return { services };
}

function groupByService(routes: DeclaredRoute[]): Record<string, DeclaredRoute[]> {
  const grouped: Record<string, DeclaredRoute[]> = {};

  for (const route of routes) {
    grouped[route.service] = [...(grouped[route.service] ?? []), route];
  }

  return grouped;
}

// The one network of the service the proxy reaches it on: its first network that is not internal,
// else `default`, else its first.
export function routedNetworkKey(model: ComposeModel, service: string): string {
  const declared = Object.keys(model.services[service]?.networks ?? {});
  const keys = declared.length ? declared : ['default'];
  const open = keys.filter((key) => model.networks[key]?.internal !== true);

  return open[0] ?? (keys.includes('default') ? 'default' : keys[0]);
}

type ServiceOverrideRequest = {
  context: DerivedContext;
  model: ComposeModel;
  service: string;
  entries: DeclaredRoute[];
};

// Preserves every network the service already belongs to in the normalized model, so the alias
// never detaches a service from its implicit `default` network, and adds the alias on the one
// network the proxy joins.
function serviceOverride(request: ServiceOverrideRequest) {
  const { context, model, service, entries } = request;
  const existing = Object.keys(model.services[service]?.networks ?? {});
  const preserved = existing.length ? existing : ['default'];
  const key = routedNetworkKey(model, service);
  const network = model.networks[key]?.name ?? `${context.composeProject}_${key}`;
  const routes = entries.map((entry) => ({ ...entry, network }));

  const networks: Record<string, unknown> = Object.fromEntries(preserved.map((name) => [name, {}]));

  networks[key] = { aliases: [routes[0].alias] };

  return {
    networks,
    labels: { [proxyRouteLabel]: encodeServiceRoutes(routes) },
  };
}
