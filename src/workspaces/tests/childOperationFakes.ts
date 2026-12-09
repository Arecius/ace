import { createGit } from '@/git/lib/client.ts';
import { container, fakeDocker, fakeInspection } from '@/stacks/tests/fakes.ts';
import { fakeRunner } from '@/workspaces/tests/fakes.ts';

export function dependencies() {
  const { runner } = fakeRunner();
  const { signal } = new AbortController();
  const { docker } = fakeDocker();

  return {
    runner,
    signal,
    git: createGit({ runner, signal }),
    docker,
    lastingDocker: docker,
    inspection: fakeInspection([container('web')]),
  };
}
