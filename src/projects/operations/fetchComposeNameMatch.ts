import { operation } from '@/core/operation.ts';
import { composeNamePrefix, hasComposeNameShape, slug } from '@/projects/lib/composeName.ts';

type FetchComposeNameMatchInput = {
  project: string;
  stack: string;
  workspaces?: string[];
  // An unrecorded workspace can be tried under the workspace part of the name itself.
  tryWorkspacePart?: boolean;
};

/**
 * Projects.FetchComposeNameMatch: compares a stack name to the project's naming pattern and
 * finds the candidate workspace names that give the same workspace part.
 *
 * @returns The workspace part and matching candidates, or a null part for an incompatible name.
 */
export const FetchComposeNameMatch = operation({
  name: 'Projects.FetchComposeNameMatch',
  context: ({ project, stack }: FetchComposeNameMatchInput) => ({ project, stack }),
  process,
});

function process({
  project,
  stack,
  workspaces = [],
  tryWorkspacePart = false,
}: FetchComposeNameMatchInput) {
  if (!hasComposeNameShape(project, stack)) {
    return { workspacePart: null, matchingWorkspaces: [] };
  }

  const workspacePart = stack.slice(composeNamePrefix(project).length).replace(/-[0-9a-f]{8}$/, '');
  const candidates = new Set(tryWorkspacePart ? [workspacePart, ...workspaces] : workspaces);

  return {
    workspacePart,
    matchingWorkspaces: [...candidates].filter((workspace) => slug(workspace) === workspacePart),
  };
}
