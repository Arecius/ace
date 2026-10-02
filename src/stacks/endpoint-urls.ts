import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { endpointVariableName } from '@/projects/validation.ts';

// The URL an endpoint has on the host port its port key resolved to.
function endpointUrl(
  manifest: Manifest,
  ports: { key: string; port: number }[],
  key: string,
): string | null {
  const endpoint = manifest.endpoints[key];
  const port = ports.find((entry) => entry.key === endpoint?.port);

  return endpoint && port
    ? new URL(
        endpoint.path,
        `${endpoint.scheme}://${manifest.ports[endpoint.port].host}:${port.port}`,
      ).href
    : null;
}

export function endpointUrlVariables(
  manifest: Manifest,
  ports: { key: string; port: number }[],
): OperationResult<Record<string, string>> {
  const variables: Record<string, string> = {};

  for (const key of Object.keys(manifest.endpoints)) {
    const url = endpointUrl(manifest, ports, key);

    if (!url) {
      return fail('endpoint_unavailable');
    }

    const variable = endpointVariableName(key);

    // Colliding keys would silently overwrite each other.
    if (variable in variables) {
      return fail('endpoint_invalid');
    }

    variables[variable] = url;
  }

  return succeed(variables);
}
