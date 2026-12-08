// The oldest Git Ace works with: the first with `worktree list --porcelain -z`. What else Ace uses
// is older (`worktree repair` is 2.29, `branch --show-current` 2.22).
export const minimumGitVersion = '2.36';

// The version in what `git --version` prints, without a vendor's or a release candidate's tail;
// null when there is none to read.
export function parseGitVersion(printed: string): string | null {
  return printed.match(/^git version (\d+\.\d+(?:\.\d+)?)/m)?.[1] ?? null;
}

export function gitTooOld(version: string): boolean {
  const [major, minor] = version.split('.').map(Number);
  const [wantedMajor, wantedMinor] = minimumGitVersion.split('.').map(Number);

  return major === wantedMajor ? minor < wantedMinor : major < wantedMajor;
}
