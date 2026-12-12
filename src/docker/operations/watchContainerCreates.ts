import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';

type WatchContainerCreatesInput = {
  docker: Pick<Docker, 'watchCreates'>;
  // The name the container will be created with.
  name: string;
  // The labels it must carry, each with its value.
  labels: Record<string, string>;
  // A container that carries any of these is not the one watched.
  without?: Record<string, string>;
};

export type ContainerCreateWatch = ReturnType<Docker['watchCreates']>;

/**
 * Docker.WatchContainerCreates: subscribes to the daemon's events for the creation and the
 * destruction of one container, by its name and labels, before anything asks for that container.
 *
 * @returns The watch, already started: `ready` says whether the daemon confirmed the subscription,
 *   `created` settles when the container is seen, `gone` when its destruction is seen or the
 *   watch ends, `id`, `destroyed` and `healthy` change while it runs, and `stop` ends it.
 */
export const WatchContainerCreates = operation({
  name: 'Docker.WatchContainerCreates',
  context: ({ name }: WatchContainerCreatesInput) => ({ name }),

  process({ docker, name, labels, without }): Promise<ContainerCreateWatch> {
    return Promise.resolve(docker.watchCreates(name, labels, without));
  },
});
