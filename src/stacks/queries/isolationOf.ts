import { canonical } from '@/infrastructure/paths.ts';
import type { ComposeModel } from '@/docker/docker.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { isolationErrors } from '@/stacks/lib/isolation.ts';

type IsolationCheck = {
  manifest: Manifest;
  bindRoots: string[];
  composeProject: string;
  model: ComposeModel;
  reservations: { key: string; host: string; port: number }[];
};

// What would break isolation between workspaces, as error identifiers; it changes nothing. A bind
// source belongs to the workspace when it is in its project directory or in the checkout of one of
// its repositories: all of the repository for a project below its top.
export async function isolationOf(check: IsolationCheck): Promise<string[]> {
  const { manifest, bindRoots, composeProject, model, reservations } = check;
  const bindSources: Record<string, (string | null)[]> = {};

  for (const [name, service] of Object.entries(model.services)) {
    bindSources[name] = [];

    for (const mount of service.volumes ?? []) {
      if (mount.type === 'bind') {
        bindSources[name].push(mount.source ? await canonical(mount.source) : null);
      }
    }
  }

  return isolationErrors({ manifest, composeProject, model, reservations, bindRoots, bindSources });
}
