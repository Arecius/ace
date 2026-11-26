// The images and services a task needs before its first step: builds, and `up --wait` unless
// read-only probes prove the required services already run as the model says.
import { z } from 'zod';
import { attempt, rejectTool } from '@/core/operation.ts';
import { DockerReadCaptureBytes, processSucceeded } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Build, type BuildResult } from '@/stacks/operations/build.ts';
import type { Invocation, RunState } from '@/tasks/lib/run-state.ts';
import type { TaskPlan } from '@/tasks/plan.ts';

async function runCompose(state: RunState, invocation: Invocation, argv: string[]): Promise<void> {
  const result = await state.compose.command({ invocation, argv });

  if (!processSucceeded(result)) {
    rejectTool('docker compose', 'compose_failed', result, {
      childExitCode: result.exitCode,
    });
  }
}

// A failed or unreadable probe is never evidence that Compose can be skipped.
async function prerequisitesCurrent(
  state: RunState,
  invocation: Invocation,
  services: string[],
  composeProject: string,
): Promise<boolean> {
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
      attempt(null, () =>
        state.compose.command({
          invocation,
          argv: ['config', '--hash', services.join(',')],
          captureBytes: DockerReadCaptureBytes,
        }),
      ),
      attempt(null, () =>
        state.cleanupDocker.command([
          'ps',
          '--all',
          '--quiet',
          '--filter',
          `label=com.docker.compose.project=${composeProject}`,
          '--filter',
          'label=com.docker.compose.oneoff=False',
        ]),
      ),
      attempt(null, () =>
        state.cleanupDocker.command([
          'image',
          'inspect',
          '--format',
          '{{json .Id}}',
          ...(images as string[]),
        ]),
      ),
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

    if (!hashes.success || !processSucceeded(hashes.data) || hashes.data.truncated) {
      return false;
    }

    const expected = new Map<string, string>();

    for (const line of hashes.data.stdout.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);

      if (parts.length !== 2 || !parts[1] || expected.has(parts[0])) {
        return false;
      }

      expected.set(parts[0], parts[1]);
    }

    if (services.some((service) => !expected.has(service))) {
      return false;
    }

    if (!listed.success || !processSucceeded(listed.data)) {
      return false;
    }

    const ids = listed.data.stdout.trim().split(/\s+/).filter(Boolean);

    if (!ids.length) {
      return false;
    }

    // Keep output bounded even when a container has a large environment.
    const template =
      '{"image":{{json .Image}},"labels":{{json .Config.Labels}},' +
      '"status":{{json .State.Status}},"healthcheck":{{json .Config.Healthcheck}},' +
      '"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}';

    const inspected = await attempt(null, () =>
      state.cleanupDocker.command(['container', 'inspect', '--format', template, ...ids]),
    );

    if (!inspected.success || !processSucceeded(inspected.data)) {
      return false;
    }

    const schema = z.object({
      image: z.string().min(1),
      labels: z.record(z.string(), z.string()),
      status: z.string(),
      healthcheck: z.object({ Test: z.array(z.string()).optional() }).nullable(),
      health: z.string().nullable(),
    });

    const currentContainers = inspected.data.stdout
      .trim()
      .split('\n')
      .map((line) => schema.parse(JSON.parse(line)));

    if (currentContainers.length !== ids.length) {
      return false;
    }

    if (!resolved.success || !processSucceeded(resolved.data)) {
      return false;
    }

    const imageIds = resolved.data.stdout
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

// Builds owners and starts only the runtime closure of declared prerequisites.
export async function startPrerequisites(
  state: RunState,
  {
    context,
    invocation,
    planned,
    waits,
  }: { context: DerivedContext; invocation: Invocation; planned: TaskPlan; waits: boolean },
): Promise<BuildResult[]> {
  const { notes } = state;
  const steps = [...planned.tasks, planned.shardSetup, planned.shardTeardown];

  const prerequisites = [...new Set(steps.flatMap((task) => (task ? task.prerequisites : [])))];
  let results: BuildResult[] = [];

  if (planned.builds.length && state.builds) {
    results = await Build.execute({
      ...state.builds,
      context,
      model: invocation.model,
      services: planned.builds,
      build: (services) => runCompose(state, invocation, ['build', ...services]),
      wait: waits,
    });

    notes.builds = results;
  } else if (planned.builds.length) {
    await runCompose(state, invocation, ['build', ...planned.builds]);
  }

  if (
    !prerequisites.length ||
    (await prerequisitesCurrent(state, invocation, prerequisites, context.composeProject))
  ) {
    return results;
  }

  await runCompose(state, invocation, ['up', '-d', '--wait', ...prerequisites]);

  return results;
}
