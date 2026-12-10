import { operation } from '@/core/operation.ts';
import {
  endpointHostVariables,
  endpointUrlVariables,
  resolveEndpoints,
} from '@/projects/lib/endpointUrls.ts';
import { resolveVariables } from '@/projects/lib/variables.ts';
import type { Manifest } from '@/projects/schemas.ts';

type FetchWorkspaceEnvironmentInput = {
  manifest: Manifest;
  ports: { key: string; port: number }[];
  workspaceName: string;
  composeProject: string;
  variantName: string | null;
};

/**
 * Projects.FetchWorkspaceEnvironment: resolves the manifest's endpoints and variables
 * against the host ports reserved for a workspace.
 *
 * @returns The endpoints and the environment variables for their URLs, hosts, and the project.
 * @error `endpoint_unavailable`: an endpoint's port has no host binding.
 * @error `endpoint_invalid`: two endpoint keys give the same environment variable name.
 */
export const FetchWorkspaceEnvironment = operation({
  name: 'Projects.FetchWorkspaceEnvironment',
  context: ({ manifest, workspaceName }: FetchWorkspaceEnvironmentInput) => ({
    project: manifest.project.id,
    workspace: workspaceName,
  }),
  validate({ manifest, ports, workspaceName }) {
    return resolveEndpoints(manifest, ports, workspaceName);
  },
  process,
});

function process(
  input: FetchWorkspaceEnvironmentInput,
  endpoints: ReturnType<typeof resolveEndpoints>,
) {
  const { manifest, ports, workspaceName, composeProject, variantName } = input;
  const variant = variantName === null ? {} : (manifest.variants[variantName]?.variables ?? {});

  const projectVariables = resolveVariables(
    { ...manifest.variables, ...variant },
    {
      namespace: composeProject,
      workspace: workspaceName,
      project: manifest.project.id,
      ports: Object.fromEntries(ports.map(({ key, port }) => [key, String(port)])),
      urls: Object.fromEntries(endpoints.map(({ key, url }) => [key, url])),
      hosts: Object.fromEntries(endpoints.map(({ key, host }) => [key, host])),
    },
  );

  return {
    endpoints,
    urlVariables: endpointUrlVariables(endpoints),
    hostVariables: endpointHostVariables(endpoints),
    projectVariables,
  };
}
