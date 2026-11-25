import { type ComposeModel } from '@/infrastructure/compose-model.ts';

export const buildCacheRepository = (projectId: string) => `ace-build-${projectId}`;

// The name Compose gives a service's built image: the service's own `image`, which the isolation
// check keeps under the Compose project, or `<project>-<service>`.
export const builtImageName = (model: ComposeModel, composeProject: string, service: string) =>
  model.services[service]?.image ?? `${composeProject}-${service}`;
