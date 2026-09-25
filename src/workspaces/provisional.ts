import type { Project } from '@/projects/schemas.ts';
import type { Installation, Reservation, Workspace } from './schemas.ts';

export function provisionalWorkspace(installation: Installation, project: Project): Workspace {
  return {
    id: '00000000-0000-4000-8000-000000000000',
    installationId: installation.id,
    name: 'default',
    root: project.root,
    composeProject: `ace-${project.manifest.project.id}-plan`,
    selectedServices: project.manifest.defaults.services,
    profiles: project.manifest.compose.profiles,
    repositories: {},
    definitionHash: project.hash,
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };
}

export function provisionalPorts(project: Project, workspace: Workspace): Reservation[] {
  return Object.keys(project.manifest.ports)
    .sort()
    .map((key, index) => ({
      daemonId: 'unobserved-plan',
      host: '127.0.0.1',
      port: project.manifest.ports[key].preferred ?? 20000 + index,
      protocol: project.manifest.ports[key].protocol,
      workspaceId: workspace.id,
      key,
    }));
}
