import { checkoutAnchor } from '@/projects/lib/ownCheckout.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { resolve } from '@std/path';
import { contains, canonical } from '@/infrastructure/paths.ts';
import { type ComposeModel } from '@/infrastructure/composeModel.ts';

type IsolationCheck = {
  manifest: Manifest;
  // The workspace's project directory: where its manifest's relative paths resolve from.
  projectRoot: string;
  composeProject: string;
  model: ComposeModel;
  reservations: { key: string; host: string; port: number }[];
};

// Reports what would break isolation between workspaces; it changes nothing.
export async function checkIsolation(check: IsolationCheck): Promise<string[]> {
  const { manifest, projectRoot, composeProject, model, reservations } = check;
  const errors: string[] = [];

  // A bind source belongs to the workspace when it is in its project directory or in the checkout
  // of one of its repositories: all of the repository for a project below its top.
  const { projectPath } = await checkoutOf(manifest, projectRoot);
  const anchor = projectPath ? checkoutAnchor(manifest, projectRoot, projectPath) : projectRoot;

  const bindRoots = [
    projectRoot,
    ...Object.values(manifest.repositories).map((repository) => resolve(anchor, repository.path)),
  ];

  for (const [name, service] of Object.entries(model.services)) {
    if (service.container_name || service.volumes_from) {
      errors.push('compose_feature_unsupported');
    }

    const sharedNamespaces = [service.network_mode, service.pid, service.ipc];

    if (sharedNamespaces.some((mode) => mode === 'host' || mode?.startsWith('service:'))) {
      errors.push('compose_feature_unsupported');
    }

    for (const mount of service.volumes ?? []) {
      if (mount.type === 'bind') {
        const source = mount.source ? await canonical(mount.source) : null;

        if (!source || !bindRoots.some((root) => contains(root, source))) {
          errors.push('resource_ownership_unknown');
        }

        if (Object.keys(manifest.repositories).length === 0) {
          errors.push('directory_bind_unsupported');
        }
      }
    }

    for (const binding of service.ports ?? []) {
      const portEntry = Object.entries(manifest.ports).find(
        ([, port]) =>
          port.service === name &&
          port.target === binding.target &&
          port.protocol === (binding.protocol ?? 'tcp'),
      );

      const reserved = reservations.find((entry) => entry.key === portEntry?.[0]);

      if (
        !reserved ||
        binding.host_ip !== reserved.host ||
        Number(binding.published) !== reserved.port
      ) {
        errors.push('port_binding_invalid');
      }
    }

    if (service.build && service.image && !service.image.startsWith(composeProject)) {
      errors.push('build_image_not_isolated');
    }
  }

  for (const [key, port] of Object.entries(manifest.ports)) {
    const reserved = reservations.find((entry) => entry.key === key);

    const matches = model.services[port.service]?.ports?.filter(
      (binding) =>
        binding.target === port.target &&
        (binding.protocol ?? 'tcp') === port.protocol &&
        Number(binding.published) === reserved?.port,
    );

    if (matches?.length !== 1) {
      errors.push('port_binding_invalid');
    }
  }

  for (const [key, volume] of Object.entries(model.volumes)) {
    const scope = manifest.resources.volumes[key]?.scope ?? 'workspace';

    if (Boolean(volume.external) !== (scope === 'external')) {
      errors.push('resource_scope_invalid');
    }

    if (!volume.external && volume.name !== `${composeProject}_${key}`) {
      errors.push('resource_ownership_unknown');
    }
  }

  for (const [key, network] of Object.entries(model.networks)) {
    if (!network.external && network.name !== `${composeProject}_${key}`) {
      errors.push('resource_ownership_unknown');
    }
  }

  return [...new Set(errors)];
}
