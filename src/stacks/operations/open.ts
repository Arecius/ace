import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { endpointVariableName } from '@/projects/validation.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type OpenInput = {
  context: DerivedContext;
  endpoint: string | null;
};

// Parent desktop-session variables xdg-open needs to reach the user's session; PATH lets the
// script resolve its helpers and the browser. They are forwarded only when present.
const linuxSessionVariables = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'PATH',
];

export type Opener = { executable: string; env: Record<string, string> };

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
    const env = Object.fromEntries(
      linuxSessionVariables.flatMap((key) => {
        const value = read(key);

        return value === undefined ? [] : [[key, value]];
      }),
    );

    return { executable: '/usr/bin/xdg-open', env };
  }

  return null;
}

/**
 * Stacks.Open: resolves the URL of the named endpoint, or of the default one. Opening a browser
 * is outside this operation.
 *
 * @returns The endpoint and its URL.
 * @error `endpoint_unknown`: no endpoint was named and there is no default, or ace.yaml does not
 *   declare it.
 * @error `endpoint_unavailable`: the endpoint has no URL in the derived environment.
 */
export function createOpen({ trace }: { trace: Trace }) {
  return operation({
    name: 'Stacks.Open',
    trace,
    validate,
    process: (_input: OpenInput, resolved) => resolved,
  });
}

function validate({ context, endpoint: named }: OpenInput) {
  const endpoint = named ?? context.manifest.defaults.endpoint;

  if (!endpoint || !Object.hasOwn(context.manifest.endpoints, endpoint)) {
    return reject('endpoint_unknown');
  }

  const url = context.environment[endpointVariableName(endpoint)];

  return url ? { endpoint, url } : reject('endpoint_unavailable');
}
