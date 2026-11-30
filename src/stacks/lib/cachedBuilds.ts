import { hashLength } from '@/stacks/lib/buildInputs.ts';

// The cached builds of a project: its tag and how long it took, by input hash.
export type CachedBuilds = Map<string, { tag: string; seconds: number }>;

// The builds a listing of the project's image tags holds. A build's tag is `<hash>-<seconds>s`;
// any other tag is not one.
export function parseCachedBuilds(tags: string): CachedBuilds {
  const builds: CachedBuilds = new Map();

  for (const name of tags.split('\n').map((line) => line.trim())) {
    const match = /^([0-9a-f]+)-(\d+)s$/.exec(name);

    if (match && match[1].length === hashLength) {
      builds.set(match[1], { tag: name, seconds: Number(match[2]) });
    }
  }

  return builds;
}
