// The file beside an owner's socket that registers its run, scoped to the run's project. The name
// without a project is the one an older Ace wrote.
export function recordFile(owner: string, project?: string): string {
  return project ? `${owner}.${encodeURIComponent(project)}.json` : `${owner}.json`;
}

// A record's file name: the owner's socket, then the project it is scoped to, when it is.
export const recordName = /^(r-[0-9a-f]{8}\.sock)(?:\.(.+))?\.json$/;
