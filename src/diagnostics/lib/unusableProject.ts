import type { RejectionError } from '@/core/operation.ts';
import type { DoctorOutput } from '@/diagnostics/operations/doctor.ts';

// Outside a project only the tools are checked; a project that cannot be read says why.
export function unusableProject(error: RejectionError): DoctorOutput['project'] {
  if (error.id === 'project_required') {
    return null;
  }

  return {
    id: null,
    manifest: { valid: false, error },
    workspaces: [],
    orphans: [],
    leftoverVolumes: [],
    ownerUnknown: [],
    invalidMarkers: [],
    helpWarnings: [],
    parallelTasks: [],
  };
}
