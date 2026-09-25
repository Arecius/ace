import type { Failure, Success } from '@/core/operation.ts';
import type { Project } from '@/projects/schemas.ts';
import type { Workspace, Resource } from './schemas.ts';

export type MaterializeInput = {
  project: Project;
  workspace: Workspace;
  repositories: string[];
  branches: Record<string, string>;
};

export type MaterializedSource = {
  project: Project;
  repositories: Workspace['repositories'];
  resources: Resource[];
};

export type MaterializationFailure = Failure & {
  retained?: {
    resources: Resource[];
    repositories: Workspace['repositories'];
  };
};

export type SourceMaterializer = {
  materialize: (
    input: MaterializeInput,
  ) => Promise<Success<MaterializedSource> | MaterializationFailure>;
};

export type WorkspaceHost = {
  daemonId: string;
  local: boolean;
  bindings: { port: number; protocol: 'tcp' | 'udp' }[];
};
