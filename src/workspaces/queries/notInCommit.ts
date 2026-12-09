import type { Git } from '@/infrastructure/git.ts';

// The files a commit does not hold; all of them when there is no commit.
export async function notInCommit(input: {
  git: Git;
  directory: string;
  commit: string | null;
  files: string[];
}): Promise<string[]> {
  const { git, directory, commit, files } = input;
  const missing: string[] = [];

  for (const file of files) {
    if (!commit || !(await git.fileMode(directory, commit, file))) {
      missing.push(file);
    }
  }

  return missing;
}
