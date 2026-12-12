import type { ProxyRoute } from '@/stacks/lib/proxyConfig.ts';
import type { ProxyDownOutput } from '@/stacks/operations/proxy/down.ts';
import type { ProxyStatusOutput } from '@/stacks/operations/proxy/status.ts';
import type { ProxySyncOutput } from '@/stacks/operations/proxy/sync.ts';
import type { ProxyTrustOutput } from '@/stacks/operations/proxy/trust.ts';
import { paintState, table, type View } from '@/cli/human/shared.ts';
import type { Style } from '@/cli/style.ts';

function routeUrl(route: ProxyRoute): string {
  const scheme = route.tls ? 'https' : 'http';

  return new URL(route.path, `${scheme}://${route.host}`).href;
}

function routeLines(routes: ProxyRoute[], style: Style): string[] {
  if (!routes.length) {
    return [style.dim('No active domain routes.')];
  }

  return [
    style.bold('Routes'),
    ...table(
      routes.map((route) => [
        style.action(routeUrl(route)),
        `${route.project} · ${route.workspace}`,
        style.dim(`${route.service}:${route.target}`),
        route.wildcard ? style.dim(`*.${route.host}`) : '',
      ]),
    ),
  ];
}

function routeCount(count: number): string {
  return `${count} ${count === 1 ? 'route' : 'routes'}`;
}

export function renderProxyStatus(view: View): string[] {
  const { data, style } = view;
  const status = data as unknown as ProxyStatusOutput;

  return [
    `${style.bold('Proxy')} ${paintState(status.state, null, style)}`,
    ...table([
      [style.dim('image'), status.image],
      [
        style.dim('networks'),
        status.networks.length ? status.networks.join(', ') : style.dim('none'),
      ],
    ]),
    ...routeLines(status.routes, style),
  ];
}

export function renderProxySync(view: View): string[] {
  const { data, style } = view;
  const sync = data as unknown as ProxySyncOutput;

  const summary = {
    started: `Proxy is ${style.good('up')} (${routeCount(sync.routes.length)})`,
    reloaded: `Proxy ${style.good('reloaded')} (${routeCount(sync.routes.length)})`,
    unchanged: `Proxy is ${style.good('up')} (${style.dim('unchanged')}, ${routeCount(sync.routes.length)})`,
    stopped: `Proxy is ${style.dim('stopped')} (no active domain routes)`,
  }[sync.action];

  return sync.routes.length ? [summary, ...routeLines(sync.routes, style)] : [summary];
}

export function renderProxyDown(view: View): string[] {
  const { data, style } = view;
  const down = data as unknown as ProxyDownOutput;

  const lines = [
    down.stopped ? `Proxy is ${style.dim('down')}` : `Proxy was ${style.dim('not running')}`,
  ];

  if (down.removedVolume) {
    lines.push(`Deleted CA volume: ${style.dim('ace-proxy-data')}`);
  }

  return lines;
}

export function renderProxyTrust(view: View): string[] {
  const { data, style } = view;
  const trust = data as unknown as ProxyTrustOutput;

  if (trust.installed) {
    return [`${style.good('Trusted')} the local proxy root CA.`, `  ${style.dim(trust.certPath)}`];
  }

  const lines = [`Local proxy root CA: ${style.dim(trust.certPath)}`];

  if (trust.command) {
    lines.push(`  Install with: ${style.action(trust.command)}`);
  } else {
    lines.push('  Install this certificate in your system trust store manually.');
  }

  return lines;
}
