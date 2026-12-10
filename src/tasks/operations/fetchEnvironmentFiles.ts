import { operation } from '@/core/operation.ts';
import { loadEnvironmentFiles } from '@/tasks/queries/environmentFiles.ts';

type FetchEnvironmentFilesInput = { paths: string[] };

/**
 * Tasks.FetchEnvironmentFiles: reads dotenv files without changing the host environment.
 *
 * @returns The variables from each file, in the supplied order.
 * @error `environment_file_missing`: a file does not exist.
 * @error `environment_file_unreadable`: a path is not a readable regular file.
 * @error `permission_required`: the system denied access to a file.
 * @error `dotenv_malformed`: a file contains invalid dotenv syntax.
 */
export const FetchEnvironmentFiles = operation({
  name: 'Tasks.FetchEnvironmentFiles',
  validate({ paths }: FetchEnvironmentFilesInput) {
    return loadEnvironmentFiles(paths);
  },
  process(_input, files) {
    return files;
  },
});
