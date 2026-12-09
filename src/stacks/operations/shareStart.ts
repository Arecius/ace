import { pause } from '@/infrastructure/localSockets.ts';
import { RunContainer } from '@/docker/operations/runContainer.ts';
import { FetchContainerLogs } from '@/docker/operations/fetchContainerLogs.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { ComposeModel } from '@/docker/lib/composeModel.ts';
import type { Cloudflared } from '@/infrastructure/cloudflared.ts';
import type { Docker, DockerInspection } from '@/docker/lib/client.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { ResolvedEndpointInfo } from '@/stacks/lib/endpointUrls.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import { routedNetworkKey } from '@/stacks/lib/proxyMounts.ts';
import { containerOfService } from '@/stacks/lib/runningServices.ts';
import {
  cloudflareTokenVariable,
  decodeShares,
  defaultShareProvider,
  hostnameUnder,
  isPublicHostname,
  isShareUser,
  ngrokTokenVariable,
  publicOriginFromLogs,
  publicUrl,
  type RunningShare,
  sameShare,
  shareArguments,
  shareAuthCaddyfile,
  shareAuthContainerName,
  shareAuthImage,
  shareAuthLabels,
  shareClientImage,
  shareContainerName,
  shareLabels,
  sharePasswordVariable,
  type ShareProvider,
  type ShareSpec,
  shareTunnelName,
} from '@/stacks/lib/shareConfig.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { ShareAwaitAnswer } from '@/stacks/operations/shareAwaitAnswer.ts';

export type ShareStartInput = {
  compose: Compose;
  docker: Docker;
  inspection: DockerInspection;
  context: DerivedContext;
  // The endpoints to publish; none means the default one, or every one with `all`.
  endpoints: string[];
  all?: boolean;
  // Absent means the provider a running share of the endpoint already uses, else the default.
  provider?: ShareProvider;
  // Sends the endpoint's local hostname to the service instead of the public one.
  rewriteHost?: boolean;
  // The public hostname of the one endpoint shared, on the provider account: a hostname of the
  // Cloudflare zone cloudflared is logged in to, or a domain reserved in ngrok.
  hostname?: string;
  // The domain every Cloudflare share gets its hostname under, one per endpoint of each stack.
  domain?: string;
  // The installed cloudflared, which creates the tunnel of a share with a hostname.
  cloudflared?: Cloudflared;
  // The credentials every request to the shares must give; absent means they ask for none.
  auth?: { user: string; password: string };
  // Publishing is confirmed: by --yes or by the answer on a terminal.
  confirmed?: boolean;
  // The ngrok account token, from the environment of whoever runs Ace or its ngrok's own file.
  ngrokToken?: string;
  // Where the token's file is written for the moment Docker reads it.
  tokenDir?: string;
  // How long the tunnel's public URL is waited for; tests shorten it.
  wait?: { attempts: number; pause: (ms: number) => Promise<void> };
  now?: () => number;
};

export type SharedEndpoint = {
  endpoint: string;
  service: string;
  provider: ShareProvider;
  url: string;
  localUrl: string;
  // The share was running already and was left as it was.
  alreadyShared: boolean;
  // Whether the tunnel was seen to answer a request for the URL, made at the provider's edge
  // without asking a resolver for the new name; null when it was not checked.
  answers: boolean | null;
  // The user the share asks a password for, and the password when this run made the share: it is
  // kept nowhere, so a share that ran already cannot say it again. Null when it asks for none.
  auth: { user: string; password: string | null } | null;
};

export type ShareStartOutput = { shares: SharedEndpoint[] };

type PlannedShare = {
  spec: ShareSpec;
  network: string;
  // The share of the endpoint Docker has now, or null.
  existing: RunningShare | null;
  // Whether a running share is kept whatever it forwards: nothing in particular was asked for.
  keepExisting: boolean;
};

const pollIntervalMs = 500;
// A tunnel's URL comes within a few seconds; half a minute covers a slow network.
const defaultWait = { attempts: 60, pause };
// The first share on a machine pulls the client's image.
const startDeadlineMs = 180000;
const logTailLength = 2000;
const hashPassword = `caddy hash-password --plaintext "$${sharePasswordVariable}"`;

// The configuration is the argument after the script.
const guardStart =
  'printf %s "$0" > /tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile --adapter caddyfile';

const tokenMissing = { id: 'share_token_missing', provider: 'ngrok', variable: ngrokTokenVariable };

/**
 * Share.Start: publishes endpoints of a running stack on the internet through a tunnel. Each
 * endpoint gets its own tunnel client, a container on the stack's network that forwards to the
 * service. A share that already runs is left as it is and its URL returned, unless another
 * provider or host header is asked for. A quick tunnel's URL is requested at the provider's edge
 * until the tunnel answers, a minute at most, so it is handed back working when it can be.
 *
 * @returns One entry per endpoint with its public URL.
 * @error `endpoint_unknown`: an endpoint is not in ace.yaml, or none was named and there is no
 *   default.
 * @error `endpoint_unavailable`: the endpoint has no URL in the derived environment.
 * @error `share_hostname_invalid` (`hostname`): the hostname asked for, or the one made from the
 *   domain, is not one a public DNS record can have.
 * @error `share_auth_invalid`: the user is not one word of letters, digits and `._@-`, or the
 *   password is empty or has a line break.
 * @error `share_hostname_one_endpoint`: one hostname was asked for and several endpoints.
 * @error `share_token_missing` (`provider`, `variable`): the provider needs an account token and
 *   the variable that holds it is not set.
 * @error `share_cloudflared_missing`: a Cloudflare share with a hostname needs cloudflared
 *   installed, and it is not.
 * @error `share_cloudflare_login_missing`: cloudflared is installed and not logged in.
 * @error `share_tunnel_failed` (`endpoint`): cloudflared could not create the tunnel of the
 *   account, its DNS record or its token.
 * @error `share_confirmation_required` (`endpoints`): the endpoints would be published and the run
 *   is not confirmed. It is the last refusal, so a caller that asks does it knowing the rest holds.
 * @error `share_service_not_running` (`service`): the endpoint's service has no running container.
 * @error `share_network_internal` (`service`): every network of the service is internal, so a
 *   tunnel on it could not reach the internet.
 * @error `share_start_failed` (`endpoint`): Docker could not start the tunnel client, or it ended
 *   before its tunnel came up.
 * @error `share_url_timeout` (`endpoint`): the tunnel client gave no public URL in time.
 */
export const ShareStart = operation({
  name: 'Share.Start',
  validate,
  process,
});

async function validate(input: ShareStartInput): Promise<PlannedShare[]> {
  const { compose, inspection, context, provider, rewriteHost = false, ngrokToken } = input;
  const endpoints = wantedEndpoints(input);

  if (input.auth && !validCredentials(input.auth)) {
    return reject('share_auth_invalid');
  }

  if (input.hostname && endpoints.length > 1) {
    return reject('share_hostname_one_endpoint');
  }

  const { model } = await compose.prepare({ context });

  const owned = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: context.composeProject,
  });

  const running = decodeShares(owned);

  const planned = endpoints.map((endpoint): PlannedShare => {
    const existing = running.find((share) => share.endpoint === endpoint.key) ?? null;

    const chosen = provider ?? existing?.provider ?? defaultShareProvider;

    const spec: ShareSpec = {
      composeProject: context.composeProject,
      endpoint: endpoint.key,
      service: endpoint.service,
      provider: chosen,
      hostname: wantedHostname(input, chosen, endpoint.key),
      auth: input.auth?.user ?? null,
      target: `${
        endpoint.proxy ? 'http' : endpoint.scheme
      }://${endpoint.service}:${endpoint.target}`,
      hostHeader: rewriteHost ? new URL(endpoint.url).host : null,
      localUrl: endpoint.url,
      path: endpoint.path,
    };

    const networkKey = routedNetworkKey(model, endpoint.service);

    return {
      spec,
      network: model.networks[networkKey]?.name ?? `${context.composeProject}_${networkKey}`,
      existing,
      keepExisting:
        provider === undefined && !rewriteHost && !input.hostname && !input.domain && !input.auth,
    };
  });

  const misnamed = planned.filter(({ spec }) => spec.hostname && !isPublicHostname(spec.hostname));

  if (misnamed.length) {
    return reject(
      ...misnamed.map(({ spec }) => ({ id: 'share_hostname_invalid', hostname: spec.hostname })),
    );
  }

  const starting = planned.filter((plan) => !keeps(plan));

  // A share that stays as it is starts no client, so it needs no token.
  if (starting.some(({ spec }) => spec.provider === 'ngrok') && !ngrokToken) {
    return reject(tokenMissing);
  }

  if (starting.some(({ spec }) => spec.provider === 'cloudflare' && spec.hostname)) {
    await requireCloudflareAccount(input);
  }

  const stopped = planned.filter(
    ({ spec }) => containerOfService(owned, spec.service)?.State?.Status !== 'running',
  );

  if (stopped.length) {
    return reject(
      ...unique(stopped.map(({ spec }) => spec.service)).map((service) => ({
        id: 'share_service_not_running',
        service,
      })),
    );
  }

  const closed = planned.filter(({ spec }) => onInternalNetwork(model, spec.service));

  if (closed.length) {
    return reject(
      ...unique(closed.map(({ spec }) => spec.service)).map((service) => ({
        id: 'share_network_internal',
        service,
      })),
    );
  }

  // Asked last: whoever answers does it knowing nothing else stands in the way.
  if (starting.length && !input.confirmed) {
    return reject({
      id: 'share_confirmation_required',
      endpoints: starting.map(({ spec }) => spec.endpoint).join(', '),
    });
  }

  return planned;
}

function validCredentials({ user, password }: { user: string; password: string }): boolean {
  return isShareUser(user) && password.length > 0 && !/[\r\n]/.test(password);
}

// The hostname a share is asked to have: the one named, or with Cloudflare one under the domain.
function wantedHostname(
  { hostname, domain, context }: ShareStartInput,
  provider: ShareProvider,
  endpoint: string,
): string | null {
  if (hostname) {
    return hostname;
  }

  return domain && provider === 'cloudflare'
    ? hostnameUnder(domain, context.composeProject, endpoint)
    : null;
}

// A tunnel with its own hostname belongs to an account, and the installed cloudflared holds its
// login.
async function requireCloudflareAccount({ cloudflared }: ShareStartInput): Promise<void> {
  if (!cloudflared || (await cloudflared.command(['--version'])) === null) {
    reject('share_cloudflared_missing');
  }

  if (!(await cloudflared.loggedIn())) {
    reject('share_cloudflare_login_missing');
  }
}

// The endpoints asked for, as the derived context resolved them.
function wantedEndpoints({ context, endpoints, all }: ShareStartInput): ResolvedEndpointInfo[] {
  const declared = Object.keys(context.manifest.endpoints);
  const fallback = context.manifest.defaults.endpoint;
  const named = endpoints.length || !fallback ? endpoints : [fallback];
  const keys = unique(all ? declared : named);

  if (!keys.length || keys.some((key) => !declared.includes(key))) {
    return reject('endpoint_unknown');
  }

  const resolved = context.endpoints ?? [];

  return keys.map(
    (key) => resolved.find((endpoint) => endpoint.key === key) ?? reject('endpoint_unavailable'),
  );
}

function onInternalNetwork(model: ComposeModel, service: string): boolean {
  return model.networks[routedNetworkKey(model, service)]?.internal === true;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

async function process(input: ShareStartInput, planned: PlannedShare[]): Promise<ShareStartOutput> {
  const shares: SharedEndpoint[] = [];

  for (const plan of planned) {
    shares.push((await keptShare(input, plan)) ?? (await startShare(input, plan)));
  }

  return { shares };
}

// Whether the endpoint's share runs and is to stay as it is.
function keeps({ spec, existing, keepExisting }: PlannedShare): boolean {
  return Boolean(existing?.running) && (keepExisting || sameShare(existing as RunningShare, spec));
}

// The running share of the endpoint when it is to be kept and its tunnel is up, or null.
async function keptShare(
  { docker }: ShareStartInput,
  plan: PlannedShare,
): Promise<SharedEndpoint | null> {
  const { existing } = plan;

  if (!existing || !keeps(plan)) {
    return null;
  }

  const origin = publicOriginFromLogs(existing, await readLogs(docker, existing.container));

  return origin
    ? shared(existing, origin, { alreadyShared: true, answers: null, password: null })
    : null;
}

async function startShare(input: ShareStartInput, plan: PlannedShare): Promise<SharedEndpoint> {
  const { docker } = input;
  const { spec } = plan;
  const container = shareContainerName(spec.composeProject, spec.endpoint);

  const guard = shareAuthContainerName(spec.composeProject, spec.endpoint);

  await removeContainer(docker, container);
  await removeContainer(docker, guard);

  try {
    // What asks for the password is there before the tunnel, so no request finds the door open.
    await runGuard(input, plan, guard);
    await runClient(input, plan, container);

    const origin = await awaitPublicOrigin(input, spec, container);

    return shared(spec, origin, {
      alreadyShared: false,
      answers: await answerOf(input, spec, origin),
      password: input.auth?.password ?? null,
    });
  } catch (error) {
    // A client without a tunnel publishes nothing: it is not left behind.
    await removeContainer(docker, container);
    await removeContainer(docker, guard);

    throw error;
  }
}

// Starts the container that asks for the password in front of the service, for a share with one.
async function runGuard(
  input: ShareStartInput,
  { spec, network }: PlannedShare,
  guard: string,
): Promise<void> {
  const { docker, auth, now = Date.now } = input;

  if (!auth) {
    return;
  }

  const refused = { id: 'share_start_failed', endpoint: spec.endpoint };
  const hashed = await passwordHash(input, auth.password);

  if (!processSucceeded(hashed) || !hashed.stdout.trim()) {
    rejectTool('docker', refused, hashed);
  }

  const started = await RunContainer.execute({
    docker,
    detached: { name: guard, network, labels: shareAuthLabels(spec) },
    image: shareAuthImage(input.context.manifest.share.images),
    command: ['sh', '-c', guardStart, shareAuthCaddyfile(spec, hashed.stdout.trim())],
    deadline: now() + startDeadlineMs,
  });

  if (!processSucceeded(started.outcome)) {
    rejectTool('docker', refused, started.outcome);
  }
}

// Caddy keeps the hash of the password, and makes it itself: the password reaches it in a file
// only the user reads, never on a command line, and stays in no container.
async function passwordHash(input: ShareStartInput, password: string): Promise<ProcessOutcome> {
  const { docker, tokenDir, now = Date.now } = input;
  const file = await Deno.makeTempFile({ dir: tokenDir, prefix: 'ace-share-', suffix: '.env' });

  try {
    await Deno.writeTextFile(file, `${sharePasswordVariable}=${password}\n`);

    return (
      await RunContainer.execute({
        docker,
        envFile: file,
        image: shareAuthImage(input.context.manifest.share.images),
        command: ['sh', '-c', hashPassword],
        deadline: now() + startDeadlineMs,
      })
    ).outcome;
  } finally {
    await Deno.remove(file).catch(missingAsNull);
  }
}

async function runClient(
  input: ShareStartInput,
  { spec, network }: PlannedShare,
  container: string,
): Promise<void> {
  const { docker, now = Date.now } = input;
  const tokenFile = await writeTokenFile(input, spec);

  try {
    const started = await RunContainer.execute({
      docker,
      detached: { name: container, network, labels: shareLabels(spec) },
      envFile: tokenFile ?? undefined,
      image: shareClientImage(input.context.manifest.share.images, spec.provider),
      command: shareArguments(spec),
      deadline: now() + startDeadlineMs,
    });

    if (!processSucceeded(started.outcome)) {
      rejectTool('docker', { id: 'share_start_failed', endpoint: spec.endpoint }, started.outcome);
    }
  } finally {
    if (tokenFile) {
      await Deno.remove(tokenFile).catch(missingAsNull);
    }
  }
}

// The token reaches the client in a file only the user reads, never on a command line; null for a
// share that needs none.
async function writeTokenFile(input: ShareStartInput, spec: ShareSpec): Promise<string | null> {
  const assignment = await tokenAssignment(input, spec);

  if (!assignment) {
    return null;
  }

  const file = await Deno.makeTempFile({
    dir: input.tokenDir,
    prefix: 'ace-share-',
    suffix: '.env',
  });

  await Deno.writeTextFile(file, `${assignment}\n`);

  return file;
}

// A share that was to stay and whose tunnel turned out to be down is started again, and needs its
// token too.
async function tokenAssignment(input: ShareStartInput, spec: ShareSpec): Promise<string | null> {
  if (spec.provider === 'ngrok') {
    return `${ngrokTokenVariable}=${input.ngrokToken ?? reject(tokenMissing)}`;
  }

  return spec.hostname
    ? `${cloudflareTokenVariable}=${await accountTunnelToken(input, spec)}`
    : null;
}

// The token that runs the tunnel of the account for this endpoint. The tunnel keeps its name and
// its DNS record from one share to the next, so the hostname stays the same.
async function accountTunnelToken(input: ShareStartInput, spec: ShareSpec): Promise<string> {
  const name = shareTunnelName(spec.composeProject, spec.endpoint);
  const listed = await cloudflare(input, spec, ['tunnel', 'list', '--name', name, '-o', 'json']);

  if (!tunnelListed(listed.stdout)) {
    await cloudflare(input, spec, ['tunnel', 'create', name]);
  }

  // A record that points somewhere else is not overwritten: cloudflared refuses, and says so.
  await cloudflare(input, spec, ['tunnel', 'route', 'dns', name, spec.hostname as string]);

  const token = await cloudflare(input, spec, ['tunnel', 'token', name]);

  return token.stdout.trim();
}

function tunnelListed(output: string): boolean {
  try {
    const tunnels: unknown = JSON.parse(output.trim() || '[]');

    return Array.isArray(tunnels) && tunnels.length > 0;
  } catch {
    return false;
  }
}

async function cloudflare(
  { cloudflared }: ShareStartInput,
  spec: ShareSpec,
  argv: string[],
): Promise<ProcessOutcome> {
  const outcome = (await cloudflared?.command(argv)) ?? reject('share_cloudflared_missing');

  if (!processSucceeded(outcome)) {
    rejectTool('cloudflared', { id: 'share_tunnel_failed', endpoint: spec.endpoint }, outcome);
  }

  return outcome;
}

async function awaitPublicOrigin(
  { docker, wait = defaultWait }: ShareStartInput,
  spec: ShareSpec,
  container: string,
): Promise<string> {
  for (let attempt = 0; attempt < wait.attempts; attempt += 1) {
    const logs = await readLogs(docker, container);
    const origin = publicOriginFromLogs(spec, logs);

    if (origin) {
      return origin;
    }

    const inspected = (await InspectContainer.execute({ docker, id: container })).inspection;

    if (inspected?.State?.Status !== 'running') {
      return rejectTool(
        spec.provider,
        { id: 'share_start_failed', endpoint: spec.endpoint },
        { stderr: logs.slice(-logTailLength), exitCode: inspected?.State?.ExitCode ?? null },
      );
    }

    await wait.pause(pollIntervalMs);
  }

  return reject({ id: 'share_url_timeout', endpoint: spec.endpoint });
}

// Only a quick tunnel is checked: its URL is given before Cloudflare serves it.
function answerOf(
  { docker, now }: ShareStartInput,
  spec: ShareSpec,
  origin: string,
): Promise<boolean | null> {
  if (spec.provider !== 'cloudflare' || spec.hostname) {
    return Promise.resolve(null);
  }

  return ShareAwaitAnswer.execute({ docker, origin, now });
}

async function readLogs(docker: Docker, container: string): Promise<string> {
  const logs = await FetchContainerLogs.execute({ docker, container });

  return `${logs.stdout}\n${logs.stderr}`;
}

async function removeContainer(docker: Docker, container: string): Promise<void> {
  if ((await InspectContainer.execute({ docker, id: container })).inspection) {
    await RemoveContainers.execute({ docker, ids: [container], output: 'outcome' });
  }
}

function shared(
  spec: ShareSpec,
  origin: string,
  state: Pick<SharedEndpoint, 'alreadyShared' | 'answers'> & { password: string | null },
): SharedEndpoint {
  const { password, ...seen } = state;

  return {
    endpoint: spec.endpoint,
    service: spec.service,
    provider: spec.provider,
    url: publicUrl(origin, spec.path),
    localUrl: spec.localUrl,
    ...seen,
    auth: spec.auth ? { user: spec.auth, password } : null,
  };
}
