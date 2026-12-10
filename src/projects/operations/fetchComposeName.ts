import { operation } from '@/core/operation.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';

type FetchComposeNameInput = Parameters<typeof composeProjectName>[0];

/**
 * Projects.FetchComposeName: derives the Compose project name from the project, workspace and
 * canonical workspace folder. The folder is hashed as supplied, after lexical normalization.
 *
 * @returns The Compose project name.
 * @error `project_name_invalid`: the project name is blank.
 * @error `workspace_name_invalid`: the workspace name is blank.
 */
export const FetchComposeName = operation({
  name: 'Projects.FetchComposeName',
  context: ({ project, workspace }: FetchComposeNameInput) => ({ project, workspace }),
  validate: composeProjectName,
  process(_input, name) {
    return name;
  },
});
