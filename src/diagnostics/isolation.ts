import type { Project } from '@/projects/schemas.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import type { Reservation, Workspace } from '@/workspaces/schemas.ts';
import { contains, canonical } from '@/infrastructure/paths.ts';

export async function validateIsolation({
  project,
  workspace,
  model,
  reservations,
}: {
  project: Project;
  workspace: Workspace;
  model: ComposeModel;
  reservations: Reservation[];
}): Promise<string[]> {
  const errors: string[] = [];
  const { manifest } = project;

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

        if (!source || !contains(workspace.root, source)) {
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

    if (service.build && service.image && !service.image.startsWith(workspace.composeProject)) {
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

    if (!volume.external && volume.name !== `${workspace.composeProject}_${key}`) {
      errors.push('resource_ownership_unknown');
    }
  }

  for (const [key, network] of Object.entries(model.networks)) {
    if (!network.external && network.name !== `${workspace.composeProject}_${key}`) {
      errors.push('resource_ownership_unknown');
    }
  }

  return [...new Set(errors)];
}
