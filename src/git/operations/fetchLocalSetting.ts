import { dirname, join } from '@std/path';
import { operation } from '@/core/operation.ts';
import { configValue } from '@/git/lib/config.ts';
import { commonDirectory } from '@/git/queries/commonDirectory.ts';
import { fileText } from '@/infrastructure/paths.ts';

export type FetchLocalSettingInput = { directory: string; section: string; key: string };

/**
 * Git.FetchLocalSetting: a value of the own configuration of the repository around `directory`,
 * which `git config` writes and no commit carries: what is true of one clone and not of another.
 * Read from the file, so that finding a project runs no process.
 *
 * @returns The value of `section.key`; null when the directory is in no repository or the value
 *   is not set.
 */
export const FetchLocalSetting = operation({
  name: 'Git.FetchLocalSetting',
  context: ({ directory, section, key }: FetchLocalSettingInput) => ({ directory, section, key }),
  process,
});

async function process({
  directory,
  section,
  key,
}: FetchLocalSettingInput): Promise<string | null> {
  for (let folder = directory; ; folder = dirname(folder)) {
    const common = await commonDirectory(folder);

    if (common) {
      return configValue((await fileText(join(common, 'config'))) ?? '', section, key);
    }

    if (dirname(folder) === folder) {
      return null;
    }
  }
}
