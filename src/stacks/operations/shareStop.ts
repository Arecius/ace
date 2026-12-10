import { FetchContainerLogs } from '@/docker/operations/fetchContainerLogs.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { announce, recordChange } from '@/core/changes.ts';
import { operation, reject, Rejection, rejectTool } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/docker/docker.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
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
    await ListContainersByLabel.execute({
      inspection,
      label: 'com.docker.compose.project',
      value: composeProject,
    }),
  );
}

// What a command that goes on says of each share; without it a refusal of Docker rejects.
type Telling = {
  removed: (share: RunningShare) => void;
  refused: (share: RunningShare, stderr: string) => void;
};

async function removeShares(
  docker: Docker,
  shares: RunningShare[],
  telling?: Telling,
): Promise<void> {
  for (const share of shares) {
    if (await removeContainer(docker, share, share.container, telling)) {
      telling?.removed(share);

      if (share.auth) {
        await removeAuthContainer(docker, share, telling);
      }
    }
  }
}

async function removeContainer(
  docker: Docker,
  share: RunningShare,
  container: string,
  telling?: Telling,
): Promise<boolean> {
  const removed = (await RemoveContainers.execute({ docker, ids: [container], output: 'outcome' }))
    .outcome;

  if (processSucceeded(removed)) {
    return true;
  }

  if (!telling) {
    return rejectTool('docker', 'share_stop_failed', removed);
  }

  telling.refused(share, removed.stderr);

  return false;
}

async function removeAuthContainer(
  docker: Docker,
  share: RunningShare,
  telling?: Telling,
): Promise<void> {
  const container = shareAuthContainerName(share.composeProject, share.endpoint);

  if ((await InspectContainer.execute({ docker, id: container })).inspection) {
    await removeContainer(docker, share, container, telling);
  }
}

// A share a command removed without being asked about shares.
export function sayShareRemoved({ endpoint, service, provider }: RunningShare): void {
  announce({ id: 'share_removed', endpoint, provider });
  recordChange('sharesRemoved', { endpoint, service, provider });
}

function sayShareLeft(
  workspace: string,
  share: Pick<RunningShare, 'endpoint' | 'provider'> | null,
  said: string,
): void {
  const failure = {
    endpoint: share?.endpoint ?? null,
    provider: share?.provider ?? null,
    stderr: said.trim(),
  };

  announce({ id: 'share_removal_failed', workspace, ...failure });
  recordChange('shareFailures', failure);
}

// Removes the shares of a stack that is stopping or going away: those of the named services, or
// every one. A share with nothing behind it would answer errors on a public URL, and its
// container on the stack's network would keep Docker from removing that network. What Docker
// refuses is said, and the caller goes on.
export async function tryRemoveSharesOfStack(
  { docker, inspection }: { docker: Docker; inspection: DockerInspection },
  { composeProject, workspaceName }: { composeProject: string; workspaceName: string },
  services: string[] = [],
): Promise<void> {
  try {
    const shares = await sharesOfStack(inspection, composeProject);

    await removeShares(
      docker,
      services.length ? shares.filter((share) => services.includes(share.service)) : shares,
      {
        removed: sayShareRemoved,
        refused: (share, stderr) => sayShareLeft(workspaceName, share, stderr),
      },
    );
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    sayShareLeft(workspaceName, null, error.details?.stderr ?? error.errors[0].id);
  }
}

// The shares of a stack with the public URL each tunnel client printed.
export async function shareStatuses(
  docker: Docker,
  shares: RunningShare[],
): Promise<ShareStatus[]> {
  const statuses: ShareStatus[] = [];

  for (const share of shares) {
    const logs = share.running
      ? await FetchContainerLogs.execute({ docker, container: share.container })
      : null;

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
