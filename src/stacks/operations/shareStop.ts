import { announce, recordChange } from '@/core/changes.ts';
import { operation, reject, Rejection, rejectTool } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import {
  decodeShares,
  publicOriginFromLogs,
  publicUrl,
  type RunningShare,
  shareAuthContainerName,
  type ShareProvider,
} from '@/stacks/lib/shareConfig.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

export type ShareStopInput = {
  docker: Docker;
  inspection: DockerInspection;
  context: DerivedContext;
  // The endpoints to stop publishing; none means every share of the workspace.
  endpoints: string[];
};

export type ShareStopOutput = {
  stopped: { endpoint: string; provider: ShareProvider }[];
};

// A share as `ace status` shows it; `url` is null while its tunnel is not up.
export type ShareStatus = {
  endpoint: string;
  service: string;
  provider: ShareProvider;
  url: string | null;
  localUrl: string;
  running: boolean;
  // The user the share asks a password for, or null.
  auth: string | null;
};

/**
 * Share.Stop: stops publishing endpoints of a workspace by removing their tunnel clients. An
 * endpoint that is not shared is left out of the result.
 *
 * @returns The shares removed.
 * @error `endpoint_unknown`: a named endpoint is not in ace.yaml.
 * @error `share_stop_failed`: Docker could not remove a tunnel client.
 */
export const ShareStop = operation({
  name: 'Share.Stop',
  validate,
  process,
});

async function validate({ inspection, context, endpoints }: ShareStopInput) {
  const declared = Object.keys(context.manifest.endpoints);

  if (endpoints.some((endpoint) => !declared.includes(endpoint))) {
    return reject('endpoint_unknown');
  }

  const shares = await sharesOfStack(inspection, context.composeProject);

  return endpoints.length ? shares.filter((share) => endpoints.includes(share.endpoint)) : shares;
}

async function process({ docker }: ShareStopInput, shares: RunningShare[]) {
  await removeShares(docker, shares);

  return { stopped: shares.map(({ endpoint, provider }) => ({ endpoint, provider })) };
}

export async function sharesOfStack(
  inspection: DockerInspection,
  composeProject: string,
): Promise<RunningShare[]> {
  return decodeShares(
    await inspection.listByLabel('container', `com.docker.compose.project=${composeProject}`),
  );
}

async function removeShares(
  docker: Docker,
  shares: RunningShare[],
  gone: (share: RunningShare) => void = () => {},
): Promise<void> {
  for (const share of shares) {
    const removed = await docker.command(['rm', '--force', share.container]);

    if (!processSucceeded(removed)) {
      rejectTool('docker', 'share_stop_failed', removed);
    }

    gone(share);

    if (share.auth) {
      await removeAuthContainer(docker, share);
    }
  }
}

async function removeAuthContainer(docker: Docker, share: RunningShare): Promise<void> {
  const container = shareAuthContainerName(share.composeProject, share.endpoint);

  if (!(await docker.inspect('container', container))) {
    return;
  }

  const removed = await docker.command(['rm', '--force', container]);

  if (!processSucceeded(removed)) {
    rejectTool('docker', 'share_stop_failed', removed);
  }
}

// Removes the shares of a stack that is stopping or going away: those of the named services, or
// every one. A share with nothing behind it would answer errors on a public URL, and its
// container on the stack's network would keep Docker from removing that network.
export async function removeSharesOfStack(
  { docker, inspection }: { docker: Docker; inspection: DockerInspection },
  composeProject: string,
  services: string[] = [],
): Promise<void> {
  const shares = await sharesOfStack(inspection, composeProject);

  await removeShares(
    docker,
    services.length ? shares.filter((share) => services.includes(share.service)) : shares,
    sayRemoved,
  );
}

// The command that got here did not name the share, so it is said.
function sayRemoved({ endpoint, service, provider }: RunningShare): void {
  announce({ id: 'share_removed', endpoint, provider });
  recordChange('sharesRemoved', { endpoint, service, provider });
}

// The same, for a stop that goes on whatever Docker says about the shares.
export async function tryRemoveSharesOfStack(
  tools: { docker: Docker; inspection: DockerInspection },
  composeProject: string,
  services: string[] = [],
): Promise<void> {
  try {
    await removeSharesOfStack(tools, composeProject, services);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }
  }
}

// The shares of a stack with the public URL each tunnel client printed.
export async function shareStatuses(
  docker: Docker,
  shares: RunningShare[],
): Promise<ShareStatus[]> {
  const statuses: ShareStatus[] = [];

  for (const share of shares) {
    const logs = share.running ? await docker.command(['logs', share.container]) : null;
    const origin = logs && publicOriginFromLogs(share, `${logs.stdout}\n${logs.stderr}`);

    statuses.push({
      endpoint: share.endpoint,
      service: share.service,
      provider: share.provider,
      url: origin ? publicUrl(origin, share.path) : null,
      localUrl: share.localUrl,
      running: share.running,
      auth: share.auth,
    });
  }

  return statuses;
}
