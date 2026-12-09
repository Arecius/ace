import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import type { CachedBuilds } from '@/stacks/lib/cachedBuilds.ts';

// What names and finds the images of a build: this copy's images and the project's cache.
export type BuiltImages = {
  docker: Docker;
  model: ComposeModel;
  composeProject: string;
  repository: string;
};

// The builds just made, to tag under their hash.
export type BuiltServices = {
  hashes: Map<string, string | null>;
  services: string[];
  seconds: number;
  // The cached builds before a forced build; null when the build was not forced.
  previous: CachedBuilds | null;
};
