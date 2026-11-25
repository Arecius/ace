import { createLoad } from '@/projects/operations/load.ts';
import type { Project } from '@/projects/schemas.ts';

// Projects.Load for a test that only needs the project: it raises as the operation does.
export function loadProject(manifestFile: string, definitionDirectory?: string): Promise<Project> {
  const Load = createLoad({
    trace: {
      invocationId: crypto.randomUUID(),
      projectId: null,
      workspaceId: null,
      report: {},
      emit: () => {},
    },
  });

  return Load.execute({ manifestFile, definitionDirectory });
}
