import { operation } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/docker/docker.ts';
import { proxyRoutesOfContext } from '@/stacks/lib/proxyConfig.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { ProxySync } from '@/stacks/operations/proxy/sync.ts';

type SyncDeclaredProxyInput = {
  docker: Docker;
  inspection: DockerInspection;
  context: DerivedContext;
};

/**
 * Stacks.SyncDeclaredProxy: reconciles the shared proxy when the stack declares proxied routes.
 *
 * @returns Nothing. A stack with no proxied routes leaves the proxy alone.
 * @error The refusals of Proxy.Sync pass through.
 */
export const SyncDeclaredProxy = operation({
  name: 'Stacks.SyncDeclaredProxy',
  context: ({ context }: SyncDeclaredProxyInput) => ({ composeProject: context.composeProject }),
  async process({ docker, inspection, context }): Promise<void> {
    if (proxyRoutesOfContext(context).length === 0) {
      return;
    }

    const { composeProject, workspaceName: workspace } = context;

    await ProxySync.execute({ docker, inspection, composeProject, workspace });
  },
});
