import type { Inspection } from '@/infrastructure/docker.ts';
import { proxyImage } from '@/stacks/lib/proxyConfig.ts';

export const shareProviders = ['cloudflare', 'ngrok'] as const;

export type ShareProvider = (typeof shareProviders)[number];

export const defaultShareProvider: ShareProvider = 'cloudflare';

// The images Ace runs unless the project's ace.yaml names others under `share.images`.
export const shareImages: Record<ShareProvider, string> = {
  cloudflare: 'cloudflare/cloudflared:2026.11.2',
  ngrok: 'ngrok/ngrok:3.39.13-alpine',
};

export type ShareImageOverrides = { cloudflare?: string; ngrok?: string; auth?: string };

export function shareClientImage(overrides: ShareImageOverrides, provider: ShareProvider): string {
  return overrides[provider] ?? shareImages[provider];
}

export function shareAuthImage(overrides: ShareImageOverrides): string {
  return overrides.auth ?? proxyImage;
}

// The variable ngrok's own tools read the account token from; Ace reads the same one.
export const ngrokTokenVariable = 'NGROK_AUTHTOKEN';

// The variable cloudflared reads the token of a tunnel of an account from.
export const cloudflareTokenVariable = 'TUNNEL_TOKEN';

// A share container belongs to its stack as a one-off container does: every listing of the stack's
// containers finds it, and none takes it for a service.
export const shareEndpointLabel = 'dev.ace.share.endpoint';

const shareProviderLabel = 'dev.ace.share.provider';
const shareServiceLabel = 'dev.ace.share.service';
const shareTargetLabel = 'dev.ace.share.target';
const shareHostHeaderLabel = 'dev.ace.share.host-header';
const shareLocalUrlLabel = 'dev.ace.share.local-url';
const sharePathLabel = 'dev.ace.share.path';
const shareHostnameLabel = 'dev.ace.share.hostname';
const shareAuthLabel = 'dev.ace.share.auth';

// The container that asks for the password stands in front of the service on this port.
const authPort = 8080;

// It belongs to its stack as the share does, and is no share itself.
export const shareAuthForLabel = 'dev.ace.share.auth-for';

// The variable the password reaches the hashing container in.
export const sharePasswordVariable = 'ACE_SHARE_PASSWORD';

// The user of a share whose credentials Ace makes.
export const defaultShareUser = 'ace';

// What one share forwards: the endpoint it publishes and where its tunnel sends the requests.
export type ShareSpec = {
  composeProject: string;
  endpoint: string;
  service: string;
  provider: ShareProvider;
  // The service as the tunnel reaches it on the stack's network: `http://web:80`.
  target: string;
  // The Host header the service receives, or null for the public hostname.
  hostHeader: string | null;
  // The public hostname asked for, on the provider account; null for the one the provider makes.
  hostname: string | null;
  // The user the share asks a password for, or null when it asks for none.
  auth: string | null;
  localUrl: string;
  path: string;
};

// A share container as Docker has it.
export type RunningShare = ShareSpec & {
  container: string;
  running: boolean;
};

export function isShareProvider(value: string): value is ShareProvider {
  return (shareProviders as readonly string[]).includes(value);
}

export function shareContainerName(composeProject: string, endpoint: string): string {
  return `${composeProject}-share-${endpoint}`;
}

// The container that asks for the password of a share, in front of its service.
export function shareAuthContainerName(composeProject: string, endpoint: string): string {
  return `${shareContainerName(composeProject, endpoint)}-auth`;
}

export function shareAuthLabels(spec: ShareSpec): Record<string, string> {
  return {
    'com.docker.compose.project': spec.composeProject,
    'com.docker.compose.oneoff': 'True',
    [shareAuthForLabel]: spec.endpoint,
  };
}

// A user name HTTP basic authentication and a Caddyfile both take as one word.
export function isShareUser(value: string): boolean {
  return /^[A-Za-z0-9._@-]{1,64}$/.test(value);
}

// The credentials in `user:password`, or null when the text is not that.
export function shareCredentials(text: string): { user: string; password: string } | null {
  const separator = text.indexOf(':');
  const user = text.slice(0, separator);
  const password = text.slice(separator + 1);

  return separator > 0 && password ? { user, password } : null;
}

// The credentials of a share: none unless asked; then those given as user:password for every
// share on this machine, else the default user with a password nobody chose. Text that is no
// user:password stays as the user, with no password, for the operation to refuse.
export function shareAuth(
  asked: boolean,
  given: string | undefined,
  password: () => string = newSharePassword,
): { user: string; password: string } | undefined {
  if (!asked) {
    return undefined;
  }

  if (given) {
    return shareCredentials(given) ?? { user: given, password: '' };
  }

  return { user: defaultShareUser, password: password() };
}

const passwordAlphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const passwordLength = 20;

// A password nobody chose: letters and digits that are not mistaken for one another.
export function newSharePassword(): string {
  const picks = crypto.getRandomValues(new Uint32Array(passwordLength));

  return Array.from(picks, (pick) => passwordAlphabet[pick % passwordAlphabet.length]).join('');
}

// What Caddy is told: ask every request for the password, then hand it to the service as it came.
export function shareAuthCaddyfile(spec: ShareSpec, passwordHash: string): string {
  const selfSigned = spec.target.startsWith('https://');

  return [
    '{',
    '\tadmin off',
    '\tauto_https off',
    '}',
    `:${authPort} {`,
    '\tbasic_auth {',
    `\t\t${spec.auth} ${passwordHash}`,
    '\t}',
    // A development service that speaks TLS itself has a certificate nobody can verify.
    selfSigned
      ? `\treverse_proxy ${spec.target} {\n\t\ttransport http {\n\t\t\ttls_insecure_skip_verify\n\t\t}\n\t}`
      : `\treverse_proxy ${spec.target}`,
    '}',
    '',
  ].join('\n');
}

// Where the tunnel sends the requests: the service, or what asks for the password in front of it.
function clientTarget(spec: ShareSpec): string {
  return spec.auth
    ? `http://${shareAuthContainerName(spec.composeProject, spec.endpoint)}:${authPort}`
    : spec.target;
}

// The tunnel a share with its own hostname keeps on the Cloudflare account, the same each time.
export function shareTunnelName(composeProject: string, endpoint: string): string {
  return `ace-${composeProject}-${endpoint}`;
}

// The hostname an endpoint gets under the machine's share domain: one label, so the domain's own
// certificate covers it.
export function hostnameUnder(domain: string, composeProject: string, endpoint: string): string {
  const label = `${composeProject}-${endpoint}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-');

  return `${label}.${domain}`;
}

const hostnameLabel = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// Whether the text is a hostname a public DNS record can have: lower-case labels, two at least.
export function isPublicHostname(value: string): boolean {
  const labels = value.split('.');

  return (
    value.length <= 253 && labels.length >= 2 && labels.every((label) => hostnameLabel.test(label))
  );
}

// The account token in the configuration file of an installed ngrok, or null: `authtoken` at the
// top of the older format, under `agent` in the newer one.
export function ngrokTokenFromConfig(text: string): string | null {
  const found = /^\s*authtoken:\s*["']?([^\s"'#]+)/m.exec(text);

  return found ? found[1] : null;
}

export function shareLabels(spec: ShareSpec): Record<string, string> {
  return {
    'com.docker.compose.project': spec.composeProject,
    'com.docker.compose.oneoff': 'True',
    [shareEndpointLabel]: spec.endpoint,
    [shareProviderLabel]: spec.provider,
    [shareServiceLabel]: spec.service,
    [shareTargetLabel]: spec.target,
    [shareHostHeaderLabel]: spec.hostHeader ?? '',
    [shareLocalUrlLabel]: spec.localUrl,
    [sharePathLabel]: spec.path,
    [shareHostnameLabel]: spec.hostname ?? '',
    [shareAuthLabel]: spec.auth ?? '',
  };
}

// What the tunnel client is started with, after the image's own entrypoint.
export function shareArguments(spec: ShareSpec): string[] {
  const { provider, hostHeader, hostname } = spec;
  const target = clientTarget(spec);
  const selfSigned = target.startsWith('https://');

  if (provider === 'ngrok') {
    return [
      'http',
      target,
      '--log=stdout',
      '--log-format=logfmt',
      ...(hostname ? [`--url=https://${hostname}`] : []),
      ...(hostHeader ? [`--host-header=${hostHeader}`] : []),
    ];
  }

  return [
    'tunnel',
    '--no-autoupdate',
    // A tunnel of the account is run by its token, which the client reads from its environment.
    ...(hostname ? ['run'] : []),
    '--url',
    target,
    ...(hostHeader ? ['--http-host-header', hostHeader] : []),
    // A development service that speaks TLS itself has a certificate no tunnel can verify.
    ...(selfSigned ? ['--no-tls-verify'] : []),
  ];
}

const publicUrlPatterns: Record<ShareProvider, RegExp> = {
  cloudflare: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
  ngrok: /\burl=(https:\/\/[^\s"]+)/,
};

// What cloudflared prints when a tunnel of an account is connected; it never prints its hostname.
const cloudflareConnected = /Registered tunnel connection/;

// The public origin of a share whose tunnel is up, or null when it is not yet: the one the tunnel
// client printed, or the hostname asked for once the client says it is connected.
export function publicOriginFromLogs(
  { provider, hostname }: Pick<ShareSpec, 'provider' | 'hostname'>,
  logs: string,
): string | null {
  if (provider === 'cloudflare' && hostname) {
    return cloudflareConnected.test(logs) ? `https://${hostname}` : null;
  }

  const found = publicUrlPatterns[provider].exec(logs);

  return found ? (found[1] ?? found[0]) : null;
}

// The public URL of the endpoint: the tunnel's origin and the endpoint's own path.
export function publicUrl(origin: string, path: string): string {
  return new URL(path, origin).href;
}

// The shares among a stack's containers, one per endpoint, in endpoint order.
export function decodeShares(containers: Inspection[]): RunningShare[] {
  const shares: RunningShare[] = [];

  for (const container of containers) {
    const share = decodeShare(container);

    if (share) {
      shares.push(share);
    }
  }

  return shares.sort((left, right) => left.endpoint.localeCompare(right.endpoint));
}

function decodeShare(container: Inspection): RunningShare | null {
  const labels = container.Config?.Labels ?? {};
  const endpoint = labels[shareEndpointLabel];
  const provider = labels[shareProviderLabel] ?? '';
  const composeProject = labels['com.docker.compose.project'];

  if (!endpoint || !composeProject || !isShareProvider(provider)) {
    return null;
  }

  return {
    composeProject,
    endpoint,
    provider,
    service: labels[shareServiceLabel] ?? '',
    target: labels[shareTargetLabel] ?? '',
    hostHeader: labels[shareHostHeaderLabel] || null,
    hostname: labels[shareHostnameLabel] || null,
    auth: labels[shareAuthLabel] || null,
    localUrl: labels[shareLocalUrlLabel] ?? '',
    path: labels[sharePathLabel] || '/',
    container:
      (container.Name ?? '').replace(/^\//, '') || shareContainerName(composeProject, endpoint),
    running: container.State?.Status === 'running',
  };
}

// Whether a running share already forwards what is asked for, so it is kept as it is.
export function sameShare(running: RunningShare, wanted: ShareSpec): boolean {
  return (
    running.running &&
    running.provider === wanted.provider &&
    running.target === wanted.target &&
    running.hostHeader === wanted.hostHeader &&
    running.hostname === wanted.hostname &&
    // Credentials are made anew each time they are asked for, so a share with a password is
    // never the one wanted again.
    running.auth === null &&
    wanted.auth === null
  );
}
