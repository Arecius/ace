import { resolve } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import { checkoutAnchor } from '@/projects/lib/ownCheckout.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { isolationErrors } from '@/stacks/lib/isolation.ts';

type IsolationCheck = {
  manifest: Manifest;
  // The workspace's project directory: where its manifest's relative paths resolve from.
  projectRoot: string;
  composeProject: string;
  model: ComposeModel;
  reservations: { key: string; host: string; port: number }[];
};

// What would break isolation between workspaces, as error identifiers; it changes nothing. A bind
// source belongs to the workspace when it is in its project directory or in the checkout of one of
// its repositories: all of the repository for a project below its top.
export async function isolationOf(check: IsolationCheck): Promise<string[]> {
  const { manifest, projectRoot, composeProject, model, reservations } = check;
  const { projectPath } = await checkoutOf(manifest, projectRoot);
  const anchor = projectPath ? checkoutAnchor(manifest, projectRoot, projectPath) : projectRoot;

  const bindRoots = [
    projectRoot,
    ...Object.values(manifest.repositories).map((repository) => resolve(anchor, repository.path)),
  ];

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
