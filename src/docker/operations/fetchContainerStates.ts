import { z } from 'zod';
import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, parseJson, tryCommand, unreadable } from '@/docker/lib/client.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type FetchContainerStatesInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  // Lives with an inspection Docker could not run, refused or answered unreadably: the result is
  // then null.
  bestEffort?: boolean;
};

export type ContainerState = {
  image: string;
  labels: Record<string, string>;
  status: string;
  // Whether the container has a healthcheck of its own or its image's.
  healthcheck: boolean;
  // The healthcheck's last verdict; null before the first or without a healthcheck.
  health: string | null;
};

// Keep output bounded even when a container has a large environment.
const template =
  '{"image":{{json .Image}},"labels":{{json .Config.Labels}},' +
  '"status":{{json .State.Status}},"healthcheck":{{json .Config.Healthcheck}},' +
  '"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}';

const StateSchema = z.object({
  image: z.string().min(1),
  labels: z.record(z.string(), z.string()),
  status: z.string(),
  healthcheck: z.object({ Test: z.array(z.string()).optional() }).nullable(),
  health: z.string().nullable(),
});

/** Reads the image, labels, status and health of containers in one inspection.
 * @returns One state per line Docker printed, in its order; null with `bestEffort` when Docker
 *   could not tell.
 * @error `docker_inspect_failed`: Docker refused the inspection.
 * @error `permission_denied`: Docker denied the inspection.
 * @error `docker_output_invalid`: Docker answered something that is not one state per line.
 */
export const FetchContainerStates = operation({
  name: 'Docker.FetchContainerStates',
  context: ({ ids }: FetchContainerStatesInput) => ({ ids }),
  validate,

  process(_input, states) {
    return states;
  },
});

async function validate(input: FetchContainerStatesInput): Promise<ContainerState[] | null> {
  const { docker, ids, bestEffort = false } = input;
  const argv = ['container', 'inspect', '--format', template, ...ids];
  const inspected = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

  if (!inspected) {
    return null;
  }

  if (!processSucceeded(inspected)) {
    return bestEffort ? null : rejectTool('docker', 'docker_inspect_failed', inspected);
  }

  const states = readStates(inspected);

  return states || bestEffort ? states : unreadable(inspected);
}

function readStates(inspected: ProcessOutcome): ContainerState[] | null {
  const states: ContainerState[] = [];

  for (const line of inspected.stdout.trim().split('\n')) {
    const parsed = StateSchema.safeParse(parseJson(line));

    if (!parsed.success) {
      return null;
    }

    const { healthcheck, ...state } = parsed.data;

    // `NONE` is how a container turns off its image's healthcheck.
    states.push({
      ...state,
      healthcheck: healthcheck !== null && healthcheck.Test?.[0] !== 'NONE',
    });
  }

  return states;
}
