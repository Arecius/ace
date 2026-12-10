import { ExecContainer } from '@/docker/operations/execContainer.ts';
import { RunContainer } from '@/docker/operations/runContainer.ts';
import { ConnectNetwork } from '@/docker/operations/connectNetwork.ts';
import { DisconnectNetwork } from '@/docker/operations/disconnectNetwork.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { currentTrace } from '@/core/trace.ts';
import { dirname, join, resolve } from '@std/path';
import { announce, type Changes, recordChange } from '@/core/changes.ts';
import { operation, reject, Rejection, rejectTool } from '@/core/operation.ts';
import type { Docker, DockerInspection, Inspection } from '@/docker/docker.ts';
import { withFileMutex } from '@/infrastructure/localSockets.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import {
  decodeContainerRoutes,
  findRouteConflicts,
  proxyContainer,
  proxyDataVolume,
  proxyImage,
  proxyManagedLabel,
  proxyProject,
  proxyRouteLabel,
  renderCaddyfile,
  routesOutsideConflicts,
  type ProxyRoute,
  type RouteConflict,
} from '@/stacks/lib/proxyConfig.ts';
import { proxyRuntimeDir } from '@/stacks/lib/proxyDir.ts';
import { EnsureProxyDir } from '@/stacks/operations/ensureProxyDir.ts';

export type ProxySyncInput = {
  docker: Docker;
  inspection: DockerInspection;
  proxyDir?: string;
  // The stack that asked for the sync: a hostname conflict it takes part in is its refusal. A
  // sync for no stack in particular refuses on any conflict.
  composeProject?: string;
  // The workspace the command works on, to name it in what is said about the proxy.
  workspace?: string;
};

export type ProxySyncOutput = {
  status: 'running' | 'stopped';
  action: 'started' | 'reloaded' | 'unchanged' | 'stopped';
  routes: ProxyRoute[];
};

/**
 * Proxy.Sync: reconciles the shared Ace Caddy proxy with all running stacks that declare proxied
 * domain endpoints. Starts or reloads Caddy when routes exist, and stops it when none remain. The
 * proxy joins the one network each routed service has the alias on, and leaves the networks of
 * stacks that no longer route. A hostname claimed by two stacks is left out of the configuration
 * for both, and the other routes are served as usual. Every change to the proxy (started,
 * reloaded, removed, a network joined or left) is announced and recorded in `proxyChanges`.
 *
 * @returns The proxy state, what action was taken, and the routes served.
 * @error `proxy_host_conflict` (`host`, `stacks`): two running stacks claim the same hostname and
 *   the sync is for one of them or for none in particular; raised after the other routes were
 *   applied.
 * @error `proxy_dir_untrusted`: the folder for the proxy's files is a symlink, belongs to another
 *   user or is not a folder.
 * @error `proxy_network_failed`: Docker could not connect the proxy to a stack's network.
 * @error `proxy_config_invalid`: Caddy rejected the generated configuration.
 * @error `proxy_port_conflict`: ports 80 or 443 on 127.0.0.1 are already in use.
 * @error `proxy_start_failed`: Docker could not start the proxy container.
 * @error `proxy_reload_failed`: Caddy could not reload the updated configuration.
 * @error `proxy_stop_failed`: Docker could not remove the idle proxy container.
 */
export const ProxySync = operation({
  name: 'Proxy.Sync',
  process,
});

// The sync a teardown or a stop ends with: a conflict or a proxy that cannot be reached is said
// and kept in `proxyFailures`, never a reason to leave the teardown half done.
export async function trySyncProxy(input: ProxySyncInput): Promise<void> {
  try {
    await ProxySync.execute(input);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    failed(error.errors[0].id, error.details?.stderr ?? '', input.workspace);
  }
}

// Said once: a `start` syncs again while its containers come up.
function failed(error: string, stderr: string, workspace: string | undefined): void {
  const failure = { error, stderr: stderr.trim(), workspace: workspace ?? null };
  const known = (currentTrace().report.proxyFailures ?? []) as Changes['proxyFailures'][];

  if (known.some((entry) => entry.error === error && entry.workspace === failure.workspace)) {
    return;
  }

  announce({ id: 'proxy_step_failed', ...failure });
  recordChange('proxyFailures', failure);
}

// Disconnects the proxy from the networks of one stack, so Docker can remove them: it refuses to
// remove a network with an active endpoint. A proxy that is absent or already out of them is fine.
export async function disconnectProxyFromStack(
  docker: Docker,
  composeProject: string,
  workspace?: string,
): Promise<void> {
  const proxy = (await InspectContainer.execute({ docker, id: proxyContainer })).inspection;

  for (const network of connectedNetworks(proxy)) {
    if (network.startsWith(`${composeProject}_`)) {
      await disconnect(docker, network, workspace);
    }
  }
}

async function disconnect(docker: Docker, network: string, workspace?: string): Promise<void> {
  const left = await DisconnectNetwork.execute({ docker, network, container: proxyContainer });

  if (processSucceeded(left.outcome)) {
    announce({ id: 'proxy_network_disconnected', network });
    changed('disconnected', workspace, network);
  } else if (!left.settled) {
    failed('proxy_network_failed', left.outcome.stderr, workspace);
  }
}

function changed(
  action: Changes['proxyChanges']['action'],
  workspace: string | undefined,
  network: string | null = null,
): void {
  recordChange('proxyChanges', { action, network, workspace: workspace ?? null });
}

function connectedNetworks(proxy: Inspection | null): string[] {
  return Object.keys(proxy?.NetworkSettings?.Networks ?? {});
}

function process(input: ProxySyncInput): Promise<ProxySyncOutput> {
  return underProxyLock(input.docker, input.proxyDir, (dir) => reconcile(input, dir));
}

/**
 * Runs `work` holding the lock every proxy sync takes, so nothing else changes which networks the
 * proxy is on meanwhile. A teardown holds it from the moment the proxy leaves a stack's networks
 * until Docker has removed them, so no sync reconnects the proxy in between. The lock sits beside
 * the folder the running proxy mounts its configuration from, and in `proxyDir` or the user's
 * runtime folder when there is none.
 *
 * @error `proxy_dir_untrusted`: the folder for the lock is a symlink, belongs to another user or is
 *   not a folder.
 */
export function withProxyLock<T>(
  docker: Docker,
  work: () => Promise<T>,
  proxyDir?: string,
): Promise<T> {
  return underProxyLock(docker, proxyDir, () => work());
}

type Locked<T> = { held: true; value: T } | { held: false; dir: string };

async function underProxyLock<T>(
  docker: Docker,
  proxyDir: string | undefined,
  work: (dir: string) => Promise<T>,
): Promise<T> {
  const first = await lockDirectory(docker, proxyDir);

  const locked = await withFileMutex(join(first, 'proxy.lock'), async (): Promise<Locked<T>> => {
    // The proxy may have been started again elsewhere while this waited for the lock.
    const current = await lockDirectory(docker, proxyDir);

    return current === first
      ? { held: true, value: await work(first) }
      : { held: false, dir: current };
  });

  if (locked.held) {
    return locked.value;
  }

  return withFileMutex(join(locked.dir, 'proxy.lock'), () => work(locked.dir));
}

// The folder holding the lock: the parent of the folder the running proxy mounts as /etc/caddy, so
// the sync and the files it writes there share one lock; else the folder asked for, else the
// user's runtime folder.
async function lockDirectory(docker: Docker, proxyDir?: string): Promise<string> {
  const mounted = proxyDir === undefined ? await mountedParent(docker) : null;

  return EnsureProxyDir.execute({ dir: mounted ?? proxyDir ?? proxyRuntimeDir() });
}

async function mountedParent(docker: Docker): Promise<string | null> {
  const source = caddyMountSource(
    (await InspectContainer.execute({ docker, id: proxyContainer })).inspection,
  );

  if (!source) {
    return null;
  }

  const parent = dirname(source);

  return (await isDirectory(parent)) ? parent : null;
}

function caddyMountSource(proxy: Inspection | null): string | null {
  if (proxy?.State?.Status !== 'running') {
    return null;
  }

  return proxy.Mounts?.find((mount) => mount.Destination === '/etc/caddy')?.Source ?? null;
}

async function reconcile(input: ProxySyncInput, dir: string): Promise<ProxySyncOutput> {
  const { docker, inspection, composeProject } = input;
  const containers = await ListContainersByLabel.execute({ inspection, label: proxyRouteLabel });
  const allRoutes = decodeContainerRoutes(containers);
  const conflicts = findRouteConflicts(allRoutes);
  const routes = routesOutsideConflicts(allRoutes, conflicts);
  const existing = (await InspectContainer.execute({ docker, id: proxyContainer })).inspection;
  const target = await caddyTarget(existing, join(dir, 'caddy'), input.proxyDir !== undefined);

  const output = routes.length
    ? await serve({
        input,
        proxy: existing,
        caddyDir: target.caddyDir,
        mountLost: target.mountLost,
        routes,
      })
    : await stopIdle(input, existing, target.caddyDir);

  rejectConflicts(conflicts, composeProject);

  return output;
}

// Refuses the conflicts the sync is answerable for, once what could be served is served.
function rejectConflicts(conflicts: RouteConflict[], composeProject?: string): void {
  const answerable = conflicts.filter(
    ({ stacks }) => composeProject === undefined || stacks.includes(composeProject),
  );

  if (answerable.length) {
    reject(
      ...answerable.map(({ host, stacks }) => ({
        id: 'proxy_host_conflict',
        host,
        stacks: stacks.join(','),
      })),
    );
  }
}

type Target = { caddyDir: string; mountLost: boolean };

// Where the proxy's configuration folder is on the host, made and checked when it is a new one. A
// proxy keeps the folder it was started with, so a sync without a folder of its own writes there;
// when that folder is gone, or a sync asks for another one, the proxy has to be started again on
// the folder wanted.
async function caddyTarget(
  proxy: Inspection | null,
  defaultCaddyDir: string,
  explicit: boolean,
): Promise<Target> {
  const source = caddyMountSource(proxy);
  const present = source ? await isDirectory(source) : false;

  if (source && present && !explicit) {
    return { caddyDir: source, mountLost: false };
  }

  const caddyDir = await EnsureProxyDir.execute({ dir: defaultCaddyDir });

  return {
    caddyDir,
    mountLost: source !== null && (!present || resolve(source) !== resolve(caddyDir)),
  };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

type ServeRequest = {
  input: ProxySyncInput;
  // The proxy as it is, or null when there is none.
  proxy: Inspection | null;
  caddyDir: string;
  // The proxy's own configuration folder is gone, so it is started again on `caddyDir`.
  mountLost: boolean;
  routes: ProxyRoute[];
};

async function serve(request: ServeRequest): Promise<ProxySyncOutput> {
  const { input, proxy, caddyDir, mountLost, routes } = request;
  const { docker, workspace } = input;
  const caddyfilePath = join(caddyDir, 'Caddyfile');
  const wanted = [...new Set(routes.map(({ network }) => network))].sort();
  const next = renderCaddyfile(routes);
  const previous = await readOptionalText(caddyfilePath);
  const running = !mountLost && proxy?.State?.Status === 'running';

  if (running) {
    await connectNetworks(input, wanted, proxy);
  }

  if (running && previous === next) {
    await disconnectStaleNetworks(input, wanted, proxy);

    return { status: 'running', action: 'unchanged', routes };
  }

  const nextPath = join(caddyDir, 'Caddyfile.next');

  await Deno.writeTextFile(nextPath, next);
  await validateCaddyfile(docker, running, caddyDir, nextPath);
  await Deno.rename(nextPath, caddyfilePath);

  if (running) {
    await reloadProxy(docker, caddyfilePath, previous);
    announce({ id: 'proxy_reloaded', workspace: workspace ?? null });
    changed('reloaded', workspace);
    await disconnectStaleNetworks(input, wanted, proxy);

    return { status: 'running', action: 'reloaded', routes };
  }

  try {
    await startProxy(docker, proxy, caddyDir);
  } catch (error) {
    // The old container goes first, as the new one takes its name and ports.
    const gone = error instanceof Rejection && error.errors[0].id !== 'proxy_stop_failed';

    if (proxy && gone) {
      announce({ id: 'proxy_replacement_failed', workspace: workspace ?? null });
      changed('removed', workspace);
    }

    throw error;
  }

  if (proxy) {
    announce({ id: 'proxy_replaced', workspace: workspace ?? null });
  } else {
    announce({ id: 'proxy_started', workspace: workspace ?? null });
  }

  changed(proxy ? 'replaced' : 'started', workspace);
  await connectNetworks(input, wanted, null);

  return { status: 'running', action: 'started', routes };
}

// Joins the proxy to every network a served route lives on that it is not on yet.
async function connectNetworks(
  { docker, workspace }: ProxySyncInput,
  wanted: string[],
  proxy: Inspection | null,
): Promise<void> {
  const connected = new Set(connectedNetworks(proxy));

  for (const network of wanted.filter((name) => !connected.has(name))) {
    const joined = await ConnectNetwork.execute({ docker, network, container: proxyContainer });

    if (processSucceeded(joined.outcome)) {
      announce({ id: 'proxy_network_connected', network });
      changed('connected', workspace, network);
    } else if (!joined.settled) {
      rejectTool('docker', 'proxy_network_failed', joined.outcome);
    }
  }
}

// Leaves the networks of stacks that serve no route any more; Docker's own `bridge` stays.
async function disconnectStaleNetworks(
  { docker, workspace }: ProxySyncInput,
  wanted: string[],
  proxy: Inspection | null,
): Promise<void> {
  for (const network of connectedNetworks(proxy)) {
    if (network !== 'bridge' && !wanted.includes(network)) {
      await disconnect(docker, network, workspace);
    }
  }
}

async function stopIdle(
  { docker, workspace }: ProxySyncInput,
  proxy: Inspection | null,
  caddyDir: string,
): Promise<ProxySyncOutput> {
  await stopIdleProxy(docker, proxy, join(caddyDir, 'Caddyfile'));

  if (proxy) {
    announce({ id: 'proxy_removed', workspace: workspace ?? null });
    changed('removed', workspace);
  }

  return { status: 'stopped', action: 'stopped', routes: [] };
}

async function stopIdleProxy(
  docker: Docker,
  proxy: Inspection | null,
  caddyfilePath: string,
): Promise<void> {
  if (proxy) {
    const removed = (
      await RemoveContainers.execute({ docker, ids: [proxyContainer], output: 'outcome' })
    ).outcome;

    if (!processSucceeded(removed)) {
      rejectTool('docker', 'proxy_stop_failed', removed);
    }
  }

  await Deno.remove(caddyfilePath).catch(missingAsNull);
}

async function validateCaddyfile(
  docker: Docker,
  running: boolean,
  caddyDir: string,
  nextPath: string,
): Promise<void> {
  const command = [
    'caddy',
    'validate',
    '--config',
    '/etc/caddy/Caddyfile.next',
    '--adapter',
    'caddyfile',
  ];

  const validated = running
    ? await ExecContainer.execute({ docker, container: proxyContainer, command })
    : (
        await RunContainer.execute({
          docker,
          image: proxyImage,
          command,
          mounts: [{ source: caddyDir, destination: '/etc/caddy', readOnly: true }],
        })
      ).outcome;

  if (!processSucceeded(validated)) {
    await Deno.remove(nextPath).catch(missingAsNull);
    rejectTool('caddy', 'proxy_config_invalid', validated);
  }
}

async function reloadProxy(
  docker: Docker,
  caddyfilePath: string,
  previous: string | null,
): Promise<void> {
  const command = ['caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'];
  const reloaded = await ExecContainer.execute({ docker, container: proxyContainer, command });

  if (processSucceeded(reloaded)) {
    return;
  }

  // Restore the previous valid config and reload it so running stacks keep serving traffic.
  if (previous !== null) {
    await Deno.writeTextFile(caddyfilePath, previous);
    await ExecContainer.execute({ docker, container: proxyContainer, command });
  }

  rejectTool('caddy', 'proxy_reload_failed', reloaded);
}

async function startProxy(
  docker: Docker,
  existing: Inspection | null,
  caddyDir: string,
): Promise<void> {
  if (existing) {
    const removed = (
      await RemoveContainers.execute({ docker, ids: [proxyContainer], output: 'outcome' })
    ).outcome;

    if (!processSucceeded(removed)) {
      rejectTool('docker', 'proxy_stop_failed', removed);
    }
  }

  const started = await RunContainer.execute({
    docker,
    image: proxyImage,
    detached: {
      name: proxyContainer,
      restart: 'unless-stopped',
      labels: {
        [proxyManagedLabel]: 'true',
        'com.docker.compose.project': proxyProject,
      },
      ports: [
        { host: '127.0.0.1:80', container: 80 },
        { host: '127.0.0.1:443', container: 443 },
      ],
    },
    mounts: [
      { source: caddyDir, destination: '/etc/caddy', readOnly: true },
      { source: proxyDataVolume, destination: '/data' },
    ],
    command: ['caddy', 'run', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'],
  });

  if (!processSucceeded(started.outcome)) {
    const id = started.portConflict ? 'proxy_port_conflict' : 'proxy_start_failed';

    rejectTool('docker', id, started.outcome);
  }
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}
