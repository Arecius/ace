// The ace.yaml contract used by other domains.
export { type Manifest, ManifestSchema, type Parallel, type Project } from './schemas.ts';

export type { ComposeEdit, SeedChoice } from './lib/initDraft.ts';

export const workspaceNamePattern = '^[a-z][a-z0-9_-]{0,39}$';
