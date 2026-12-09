import { operation, reject } from '@/core/operation.ts';
import { endpointVariableName } from '@/projects/lib/validation.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type ResolvedEndpoint = { endpoint: string; url: string };

type OpenInput = {
  context: DerivedContext;
  endpoint: string | null;
};

export type Opener = { executable: string; env: Record<string, string> };

// Parent desktop-session variables xdg-open needs to reach the user's session; PATH lets the
// script resolve its helpers and the browser. They are forwarded only when present.
const linuxSessionVariables = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'PATH',
];

/**
 * Stacks.Open: resolves the URL of the named endpoint, or of the default one. Opening a browser
 * is outside this operation.
 *
 * @returns The endpoint and its URL.
 * @error `endpoint_unknown`: no endpoint was named and there is no default, or ace.yaml does not
 *   declare it.
 * @error `endpoint_unavailable`: the endpoint has no URL in the derived environment.
 */
export const Open = operation({
  name: 'Stacks.Open',
  validate,
  process,
});

function validate({ context, endpoint: named }: OpenInput): ResolvedEndpoint {
  const endpoint = named ?? context.manifest.defaults.endpoint;

  if (!endpoint || !Object.hasOwn(context.manifest.endpoints, endpoint)) {
    return reject('endpoint_unknown');
  }

  const url = endpointUrl(context, endpoint);

  return url ? { endpoint, url } : reject('endpoint_unavailable');
}

function process(_input: OpenInput, resolved: ResolvedEndpoint): ResolvedEndpoint {
  return resolved;
}

// The URL of a declared endpoint, the one `ace open` and `ace status` give; undefined when the
// derived environment has none.
export function endpointUrl(
  context: Pick<DerivedContext, 'environment'>,
  endpoint: string,
): string | undefined {
  return context.environment[endpointVariableName(endpoint)];
}

// Platform-aware opener by absolute path, matching the launcher's run grant; never a PATH lookup.
// The platform and parent environment are injectable so each branch is testable on any host.
export function resolveOpener(
  os: typeof Deno.build.os = Deno.build.os,
  read: (key: string) => string | undefined = (key) => Deno.env.get(key),
): Opener | null {
  if (os === 'darwin') {
    return { executable: '/usr/bin/open', env: {} };
  }

  if (os === 'linux') {
    return { executable: '/usr/bin/xdg-open', env: sessionEnvironment(read) };
  }

  return null;
}

function sessionEnvironment(read: (key: string) => string | undefined): Record<string, string> {
  const present: [string, string][] = [];

  for (const key of linuxSessionVariables) {
    const value = read(key);

    if (value !== undefined) {
      present.push([key, value]);
    }
  }

  return Object.fromEntries(present);
}
