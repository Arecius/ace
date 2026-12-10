// The workspaces contract used by the command line and the domains above workspaces.
export type { OtherCheckouts } from './queries/otherCheckouts.ts';

// What a named workspace may be called.
export const workspaceNamePattern = '^[a-z][a-z0-9_-]{0,39}$';
