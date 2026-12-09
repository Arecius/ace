import { z } from 'zod';
import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/infrastructure/docker.ts';
import { type Compose, tryCompose } from '@/stacks/compose.ts';
import { DockerReadCaptureBytes, processSucceeded } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Build, type BuildDependencies, type BuildResult } from '@/stacks/operations/build.ts';
import type { Invocation, RunNotes } from '@/tasks/lib/runState.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';

type StartPrerequisitesInput = {
  compose: Compose;
  // Looks at the running containers and images.
  docker: Docker;
  // Reuses images built by other copies of the project; without it every image is built.
  builds?: BuildDependencies;
  context: DerivedContext;
  invocation: Invocation;
  planned: TaskPlan;
  waits: boolean;
  // Where the images built go as soon as they are (`taskBuilds`), so a refusal of `up` after them
  // still reports them.
  notes: RunNotes;
};

/**
 * Tasks.StartPrerequisites: the images and services a task needs before its first step: the
 * builds, then only the runtime closure of the declared prerequisites with `up --wait`, unless
 * read-only probes prove the required services already run as the model says.
 *
 * @returns Each image the run needed, reused from an identical build or built now; empty without
 *   shared builds.
 * @error `compose_failed`: Compose refused a build or the start of the services; its exit code
 *   goes in the field `childExitCode`.
 * @error Those of `Stacks.Build` pass through.
 */
export const StartPrerequisites = operation({
  name: 'Tasks.StartPrerequisites',
  process,
});

async function process(input: StartPrerequisitesInput): Promise<BuildResult[]> {
  const { compose, builds, context, invocation, planned, waits, notes } = input;
  const steps = [...planned.tasks, planned.shardSetup, planned.shardTeardown];

  const prerequisites = [...new Set(steps.flatMap((task) => (task ? task.prerequisites : [])))];
  let results: BuildResult[] = [];

  if (planned.builds.length && builds) {
    results = await Build.execute({
      ...builds,
      context,
      model: invocation.model,
      services: planned.builds,
      build: (services) => runCompose(compose, invocation, ['build', ...services]),
      wait: waits,
    });

    notes.taskBuilds = results;
  } else if (planned.builds.length) {
    await runCompose(compose, invocation, ['build', ...planned.builds]);
  }

  if (!prerequisites.length || (await prerequisitesCurrent(input, prerequisites))) {
    return results;
  }

  await runCompose(compose, invocation, ['up', '-d', '--wait', ...prerequisites]);

  return results;
}

async function runCompose(compose: Compose, invocation: Invocation, argv: string[]): Promise<void> {
  const result = await compose.command({ invocation, argv });

  if (!processSucceeded(result)) {
    rejectTool('docker compose', 'compose_failed', result, {
      childExitCode: result.exitCode,
    });
  }
}

// A failed or unreadable probe is never evidence that Compose can be skipped.
async function prerequisitesCurrent(
  { compose, docker, invocation, context }: StartPrerequisitesInput,
  services: string[],
): Promise<boolean> {
  const { composeProject } = context;

  try {
    const images = [
      ...new Set(services.map((service) => invocation.model.services[service]?.image)),
    ];

    if (images.some((image) => !image)) {
      return false;
    }

    // These read-only probes are independent. Wait for every result, including a thrown
    // probe, before falling back to `up --wait` so no probe outlives this check.
    const probes = await Promise.allSettled([
      tryCompose(compose, {
        invocation,
        argv: ['config', '--hash', services.join(',')],
        captureBytes: DockerReadCaptureBytes,
      }),
      tryCommand(docker, [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${composeProject}`,
        '--filter',
        'label=com.docker.compose.oneoff=False',
      ]),
      tryCommand(docker, ['image', 'inspect', '--format', '{{json .Id}}', ...(images as string[])]),
    ]);

    const [hashProbe, listProbe, imageProbe] = probes;

    if (
      hashProbe.status !== 'fulfilled' ||
      listProbe.status !== 'fulfilled' ||
      imageProbe.status !== 'fulfilled'
    ) {
      return false;
    }

    const hashes = hashProbe.value;
    const listed = listProbe.value;
    const resolved = imageProbe.value;

    if (!hashes || !processSucceeded(hashes) || hashes.truncated) {
      return false;
    }

    const expected = new Map<string, string>();

    for (const line of hashes.stdout.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);

      if (parts.length !== 2 || !parts[1] || expected.has(parts[0])) {
        return false;
      }

      expected.set(parts[0], parts[1]);
    }

    if (services.some((service) => !expected.has(service))) {
      return false;
    }

    if (!listed || !processSucceeded(listed)) {
      return false;
    }

    const ids = listed.stdout.trim().split(/\s+/).filter(Boolean);

    if (!ids.length) {
      return false;
    }

    // Keep output bounded even when a container has a large environment.
    const template =
      '{"image":{{json .Image}},"labels":{{json .Config.Labels}},' +
      '"status":{{json .State.Status}},"healthcheck":{{json .Config.Healthcheck}},' +
      '"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}';

    const inspected = await tryCommand(docker, [
      'container',
      'inspect',
      '--format',
      template,
      ...ids,
    ]);

    if (!inspected || !processSucceeded(inspected)) {
      return false;
    }

    const schema = z.object({
      image: z.string().min(1),
      labels: z.record(z.string(), z.string()),
      status: z.string(),
      healthcheck: z.object({ Test: z.array(z.string()).optional() }).nullable(),
      health: z.string().nullable(),
    });

    const currentContainers = inspected.stdout
      .trim()
      .split('\n')
      .map((line) => schema.parse(JSON.parse(line)));

    if (currentContainers.length !== ids.length) {
      return false;
    }

    if (!resolved || !processSucceeded(resolved)) {
      return false;
    }

    const imageIds = resolved.stdout
      .trim()
      .split('\n')
      .map((line) => z.string().min(1).parse(JSON.parse(line)));

    if (imageIds.length !== images.length) {
      return false;
    }

    return services.every((service) => {
      const matches = currentContainers.filter(
        (container) => container.labels['com.docker.compose.service'] === service,
      );

      return (
        matches.length > 0 &&
        matches.every(
          (container) =>
            container.labels['com.docker.compose.project'] === composeProject &&
            container.labels['com.docker.compose.oneoff'] === 'False' &&
            container.status === 'running' &&
            (container.health === 'healthy' ||
              (container.health === null &&
                (container.healthcheck === null || container.healthcheck.Test?.[0] === 'NONE'))) &&
            container.image ===
              imageIds[images.indexOf(invocation.model.services[service].image)] &&
            container.labels['com.docker.compose.config-hash'] === expected.get(service),
        )
      );
    });
  } catch {
    return false;
  }
}
