import { operation } from '@/core/operation.ts';
import { endpointVariableName } from '@/projects/lib/validation.ts';

type FetchEndpointUrlInput = {
  environment: Record<string, string>;
  endpoint: string;
};

/**
 * Projects.FetchEndpointUrl: looks up an endpoint's URL in the workspace's environment.
 *
 * @returns The published URL or undefined when no URL is present.
 */
export const FetchEndpointUrl = operation({
  name: 'Projects.FetchEndpointUrl',
  context: ({ endpoint }: FetchEndpointUrlInput) => ({ endpoint }),
  process({ environment, endpoint }) {
    return environment[endpointVariableName(endpoint)];
  },
});
