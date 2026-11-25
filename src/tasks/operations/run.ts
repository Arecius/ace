import { resolve } from '@std/path';
import { z } from 'zod';
import {
  attempt,
  fail,
  type Failure,
  failWithDetails,
  type OperationResult,
  succeed,
  toolFailure,
  unwrap,
} from '@/core/operation.ts';
import { onSystemError } from '@/core/system-error.ts';
import {
  environmentArguments,
  loadEnvironmentFiles,
  resolveTaskEnvironment,
} from '@/tasks/lib/environment.ts';
import type { Compose } from '@/stacks/compose.ts';
import { type Docker, type DockerInspection, engineCapacity } from '@/infrastructure/docker.ts';
import { DockerReadCaptureBytes, processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { generateOperationLabels } from '@/stacks/ownership.ts';
import { removeStandins } from '@/stacks/standins.ts';
import { createExec } from '@/tasks/operations/exec.ts';
import { planTask } from '@/tasks/plan.ts';
import { writeShardLimits } from '@/tasks/shard-limits.ts';
import { chooseShards, type ShardChoice, type ShardResult, type ShardRun } from '@/tasks/shards.ts';
import {
  acquireSlots,
  hostCapacity,
  readHeld,
  type SlotAmount,
  type SlotHolder,
  slotPoolDir,
} from '@/slots/pool.ts';
import { openRunOwner, recoverTaskRuns, withRunAdmission } from '@/stacks/run-owner.ts';
import { requiresTerminal } from '@/tasks/validation.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { BuildResult, SharedBuilds } from '@/stacks/shared-builds.ts';
import { type ComposeInvocation } from '@/infrastructure/compose.ts';

type RunInput = {
  context: DerivedContext;
  task: string;
  forwarded: string[];
  // The caller shares a JSON channel with the child, which a terminal task cannot do.
  json?: boolean;
  // `--shards N`: how many shards a task with a parallel block runs, whatever ace.yaml says.
  shards?: number;
  // false (`--no-wait`, ACE_NO_WAIT) takes the machine's slots at once, even over its capacity.
  wait?: boolean;
};

export type RunOutput = {
  task: string;
  completed: string[];
  // How the shards of a task with a parallel block went.
  shards?: ShardRun;
  // How long each step that declares cpus waited for the machine's slots.
  slotWaits?: SlotWait[];
  // Each image the run needed: reused from an identical build or built now.
  builds?: BuildResult[];
};

export type SlotWait = { task: string; waitedMs: number };

// Where the shards of a run take their slots and write their limits, and where Ace says what it
// does while they run (the count, a wait for slots).
export type ShardHost = {
  slotsDir: string;
  temporaryFolder: string;
  signal?: AbortSignal;
  notice: (line: string) => void;
};

type TaskPlan = Extract<ReturnType<typeof planTask>, { success: true }>['data'];

type PlannedTask = TaskPlan['tasks'][number];

type Invocation = ComposeInvocation;

// Docker can finish creating a step's container after the Compose client that asked for it was
// ended: on a real engine, Ctrl-C or SIGTERM ends `docker compose run` within a tenth of a second,
// and the container appears later, in state Created, or stays running. So every step's container
// has a name of its own and a create-event watch started before Compose. A name holder alone
// cannot prove that an earlier create request will not reach Docker after its release.
const claimDeadlineMs = 20000;
const claimPauseMs = 100;
// Observe the holder after queued Docker work has had a turn, before releasing its name.
const claimObservationMs = 250;

// What `docker rm` answers for a container Docker is already removing, as it does for a `--rm`
// container whose task was ended: it is going, and its name is free once it has gone.
const removing = /removal of container .+ is already in progress/i;

const pause = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

function validate({ context, task, forwarded, json = false, shards }: RunInput): string[] {
  const { manifest } = context;
  const definition = manifest.tasks[task];

  if (!definition) {
    return ['task_unknown'];
  }

  if (shards !== undefined && !definition.parallel) {
    return ['task_shards_invalid'];
  }

  if (forwarded.length && definition.forwardArgs !== 'append') {
    return ['task_arguments_not_allowed'];
  }

  return json && requiresTerminal(manifest, task) ? ['interactive_json_not_allowed'] : [];
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Bytes the way ace.yaml writes them: `512m`, `1.5g`.
function formatBytes(bytes: number): string {
  const [unit, size] = (
    [
      ['g', 1024 ** 3],
      ['m', 1024 ** 2],
      ['k', 1024],
    ] as const
  ).find(([, value]) => bytes >= value) ?? ['', 1];

  return `${Math.round((bytes / size) * 10) / 10}${unit}`;
}

const formatCpus = (cpus: number) => String(Math.round(cpus * 1000) / 1000);

// `test  6 shards (auto: 8 CPUs, 2 held by other runs)`; memory is named when the shards budget it.
export function shardHeader(
  task: string,
  count: number,
  choice: ShardChoice,
  memoryBytes: number | null,
): string {
  const reasons: Record<ShardChoice['by'], () => string> = {
    flag: () => `--shards ${count}`,
    arguments: () => 'arguments after --',
    fixed: () => 'set in ace.yaml',
    auto: () => {
      const { capacity, held } = choice as Extract<ShardChoice, { by: 'auto' }>;

      return [
        `auto: ${formatCpus(capacity.cpus)} CPUs`,
        held.cpus ? `, ${formatCpus(held.cpus)} held by other runs` : '',
        memoryBytes === null ? '' : `; ${formatBytes(capacity.memoryBytes)} memory`,
        memoryBytes !== null && held.memoryBytes
          ? `, ${formatBytes(held.memoryBytes)} held by other runs`
          : '',
      ].join('');
    },
  };

  return `${task}  ${plural(count, 'shard')} (${reasons[choice.by]()})`;
}

// `shop-review/test (4 shards)`: who holds slots, one entry per run, in the order they answered.
export function describeHolders(holders: SlotHolder[]): string {
  const runs = new Map<string, number>();

  for (const { owner, pid } of holders) {
    const name = owner
      ? `${owner.stack}/${owner.task}`
      : `a run${pid === null ? '' : ` (pid ${pid})`}`;

    const key = owner ? `${name}\0${pid}` : `${name}\0${runs.size}`;

    runs.set(key, (runs.get(key) ?? 0) + (owner?.shard === undefined ? 0 : 1));
  }

  return [...runs]
    .map(([key, shards]) => {
      const name = key.split('\0')[0];

      return shards ? `${name} (${plural(shards, 'shard')})` : name;
    })
    .join(', ');
}

function describeWait(
  held: SlotAmount,
  holders: SlotHolder[],
  capacity: SlotAmount,
  budgetsMemory: boolean,
): string {
  const named = describeHolders(holders) || 'other runs';

  return `waiting for a machine slot: ${describeHeld(
    held,
    capacity,
    budgetsMemory,
  )} held by ${named}`;
}

// `8 of 8 CPUs`, with memory when the request budgets it.
function describeHeld(held: SlotAmount, capacity: SlotAmount, budgetsMemory: boolean): string {
  const cpus = `${formatCpus(held.cpus)} of ${formatCpus(capacity.cpus)} CPUs`;

  const memory = budgetsMemory
    ? ` and ${formatBytes(held.memoryBytes)} of ${formatBytes(capacity.memoryBytes)} memory`
    : '';

  return `${cpus}${memory}`;
}

const exitOf = (result: OperationResult<void>): number | null =>
  result.success ? 0 : (result.details?.exitCode ?? null);

// One shard's result from its steps: a cancel wins, then running out of time, then the first step
// that failed.
function shardOutcome(
  setup: OperationResult<void>,
  task: OperationResult<void> | null,
  teardown: OperationResult<void>,
): Pick<ShardResult, 'result' | 'exitCode' | 'errors'> {
  const steps = [setup, task, teardown].filter((step) => step !== null);
  const errors = [...new Set(steps.flatMap((step) => step.errors))];

  const endedBy = (error: string) => (step: OperationResult<void> | null) =>
    step !== null && !step.success && step.errors.includes(error);

  const cancelled = endedBy('operation_cancelled');
  const timedOut = endedBy('operation_timeout');

  if (cancelled(setup) || cancelled(task)) {
    return { result: 'cancelled', exitCode: null, errors };
  }

  if (timedOut(setup) || timedOut(task)) {
    return { result: 'timed_out', exitCode: null, errors };
  }

  if (!setup.success) {
    return { result: 'setup_failed', exitCode: exitOf(setup), errors };
  }

  if (task && !task.success) {
    return { result: 'failed', exitCode: exitOf(task), errors };
  }

  if (!teardown.success) {
    return { result: 'teardown_failed', exitCode: exitOf(teardown), errors };
  }

  return { result: 'ok', exitCode: 0, errors };
}

function defaultShardHost(): ShardHost {
  return {
    slotsDir: slotPoolDir(),
    temporaryFolder: Deno.env.get('TMPDIR') || '/tmp',
    notice: () => {},
  };
}

// design.md §15.2: task files are relative to the task repository, inferred only when exactly
// one repository maps to the task service, otherwise to the manifest directory.
function environmentDirectory({ project, manifest }: DerivedContext, taskId: string): string {
  const task = manifest.tasks[taskId];
  const mapped = manifest.services[task.service]?.repositories ?? [];
  const repository = task.repository ?? (mapped.length === 1 ? mapped[0] : null);

  return repository
    ? resolve(project.root, manifest.repositories[repository].path)
    : project.directory;
}

type Steps = { compose: Compose; Exec: ReturnType<typeof createExec> };

type StepOptions = {
  steps?: Steps;
  // Added to the task's own environment: a shard's ACE_SHARD and ACE_SHARDS.
  environment?: Record<string, string>;
  // The label value of the step's container, so ending it never ends another step's.
  operation?: string;
  linePrefix?: string;
  // Ends the step early, as a cancel does: the sharded run's task deadline.
  until?: AbortSignal;
};

export function createRun({
  compose,
  inspection,
  cleanupDocker,
  cleanupTimeoutMs = claimDeadlineMs,
  teardownCompose,
  teardownInspection,
  shardHost,
  builds,
  cancel = () => {},
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupDocker: Docker;
  // Programmatic test seam: no manifest or environment override of the production bound.
  cleanupTimeoutMs?: number;
  // Built on a signal a cancel does not reach, so shard teardowns still run after one; only a
  // second signal (or their own timeout) ends them.
  teardownCompose?: Compose;
  teardownInspection?: DockerInspection;
  shardHost?: ShardHost;
  // Reuses images built by other copies of the project; without it every run builds.
  builds?: SharedBuilds;
  cancel?: () => void;
  trace: Trace;
}) {
  const operationId = trace.invocationId;
  let runTaskName = '';
  const { report } = trace;
  const Exec = createExec({ compose, inspection, trace });
  // Step containers started so far, which tells apart the names of a run's steps.
  let containers = 0;
  let owner: ReturnType<typeof openRunOwner> | undefined;
  const live: Steps = { compose, Exec };
  const cleanupDeadlines = new Map<string, number>();

  function cleanupDeadline(label: string): number {
    const deadline = cleanupDeadlines.get(label) ?? Date.now() + cleanupTimeoutMs;
    cleanupDeadlines.set(label, deadline);

    return deadline;
  }

  const lasting: Steps = teardownCompose
    ? {
        compose: teardownCompose,
        Exec: createExec({
          compose: teardownCompose,
          inspection: teardownInspection ?? inspection,
          trace,
        }),
      }
    : live;

  async function runCompose(
    invocation: Invocation,
    argv: string[],
  ): Promise<OperationResult<void>> {
    const result = await compose.command({ invocation, argv });

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return toolFailure('docker compose', 'compose_failed', result.data);
    }

    return succeed(undefined);
  }

  // A failed or unreadable probe is never evidence that Compose can be skipped.
  async function prerequisitesCurrent(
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
        compose.command({
          invocation,
          argv: ['config', '--hash', services.join(',')],
          captureBytes: DockerReadCaptureBytes,
        }),
        cleanupDocker.command([
          'ps',
          '--all',
          '--quiet',
          '--filter',
          `label=com.docker.compose.project=${composeProject}`,
          '--filter',
          'label=com.docker.compose.oneoff=False',
        ]),
        cleanupDocker.command([
          'image',
          'inspect',
          '--format',
          '{{json .Id}}',
          ...(images as string[]),
        ]),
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

      const inspected = await cleanupDocker.command([
        'container',
        'inspect',
        '--format',
        template,
        ...ids,
      ]);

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
                  (container.healthcheck === null ||
                    container.healthcheck.Test?.[0] === 'NONE'))) &&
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
  async function startPrerequisites(
    context: DerivedContext,
    invocation: Invocation,
    planned: TaskPlan,
    waits: boolean,
  ): Promise<OperationResult<BuildResult[]>> {
    const steps = [...planned.tasks, planned.shardSetup, planned.shardTeardown];

    const prerequisites = [...new Set(steps.flatMap((task) => (task ? task.prerequisites : [])))];
    let results: BuildResult[] = [];

    if (planned.builds.length && builds) {
      const prepared = await attempt(trace, () =>
        builds.prepare({
          context,
          model: invocation.model,
          services: planned.builds,
          build: async (services) => unwrap(await runCompose(invocation, ['build', ...services])),
          wait: waits,
        }),
      );

      if (!prepared.success) {
        return prepared;
      }

      results = prepared.data;
      report.builds = results;
    } else if (planned.builds.length) {
      const built = await runCompose(invocation, ['build', ...planned.builds]);

      if (!built.success) {
        return built;
      }
    }

    if (
      !prerequisites.length ||
      (await prerequisitesCurrent(invocation, prerequisites, context.composeProject))
    ) {
      return succeed(results);
    }

    const started = await runCompose(invocation, ['up', '-d', '--wait', ...prerequisites]);

    return started.success ? succeed(results) : started;
  }

  // Removes only containers that carry this operation's label and belong to the derived project.
  async function removeOwnedContainers(
    composeProject: string,
    operationLabel: string,
  ): Promise<boolean> {
    const deadline = cleanupDeadline(operationLabel);
    const filter = `label=dev.ace.operation=${operationLabel}`;

    const listed = await cleanupDocker.command(
      ['ps', '--all', '--quiet', '--filter', filter],
      deadline,
    );

    if (!listed.success || !processSucceeded(listed.data)) {
      return false;
    }

    const ids = listed.data.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    // Shards that end at once add to the same list.
    const removed = (report.removedContainers as string[] | undefined) ?? [];
    report.removedContainers = removed;

    for (const id of ids) {
      const inspected = await cleanupDocker.inspect('container', id, deadline);

      if (!inspected.success) {
        return false;
      }

      const labels = inspected.data?.Config?.Labels ?? inspected.data?.Labels ?? {};

      if (
        labels['com.docker.compose.project'] === composeProject &&
        labels['dev.ace.operation'] === operationLabel
      ) {
        const containerId = inspected.data?.Id;

        if (!containerId) {
          return false;
        }

        const removal = await cleanupDocker.command(['rm', '--force', containerId], deadline);

        if (!removal.success) {
          return false;
        }

        const done = processSucceeded(removal.data);

        // One Docker is already removing is left to it; a step's claim waits for its name.
        if (!done && !removing.test(removal.data.stderr)) {
          return false;
        }

        if (done) {
          removed.push(id);
        }
      }
    }

    return true;
  }

  // Looks once more for containers of the given labels and removes them, as removeOwnedContainers
  // does: what a step left behind after its own cleanup. Answers the labels whose containers could
  // not all be listed or removed.
  async function sweep(composeProject: string, labels: string[]): Promise<Set<string>> {
    const incomplete = new Set<string>();

    for (const label of labels) {
      let complete = false;

      try {
        complete = await removeOwnedContainers(composeProject, label);
      } catch {
        // Failed inspection cannot establish that cleanup finished.
      }

      if (!complete) {
        incomplete.add(label);
        const pending = (report.cleanupPending as string[] | undefined) ?? [];

        if (!pending.some((name) => name.includes(label))) {
          report.cleanupPending = [...pending, label];
        }
      }
    }

    return incomplete;
  }

  // One try at holding the step's container name with a container of Ace's own, which never
  // starts and is removed after observation. This establishes only a temporary reservation;
  // runContainer also observes create events after release. It uses the step's own image; while
  // the engine does not have that image (a pull that was ended) the name is tried `again`, and
  // nothing is proven if it never comes. A container of the step that has the name is removed and
  // the name tried `again`, as it is while Docker is still creating or removing one. `refused`: the
  // name is another project's or another run's, or Docker could not do what was asked.
  async function tryClaim(
    composeProject: string,
    operationLabel: string,
    name: string,
    image: string,
    deadline: number,
  ): Promise<'held' | 'again' | 'refused'> {
    let createdId: string | undefined;
    let held = false;
    let freed = true;
    let creationFailed = false;
    let createdSuccessfully = false;
    let created;

    try {
      created = await cleanupDocker.command(
        [
          'create',
          '--name',
          name,
          '--label',
          `com.docker.compose.project=${composeProject}`,
          '--label',
          `dev.ace.operation=${operationLabel}`,
          '--label',
          'dev.ace.standin=true',
          '--network',
          'none',
          '--pull',
          'never',
          image,
          // Never run, but an image with no command of its own refuses a container without one.
          'true',
        ],
        deadline,
      );

      if (created.success && processSucceeded(created.data)) {
        createdSuccessfully = true;
        createdId = created.data.stdout.trim() || undefined;
        held = Boolean(createdId);
        await pause(Math.max(0, Math.min(claimObservationMs, deadline - Date.now())));
      }
    } catch {
      creationFailed = true;
    } finally {
      // If the response was lost, recover the ID from the unique name, verifying both labels.
      // Once an ID is known, even an unrelated replacement under the name cannot be removed.
      if (createdSuccessfully || creationFailed) {
        try {
          const inspected = await cleanupDocker.inspect('container', createdId ?? name, deadline);

          if (!inspected.success) {
            freed = false;
          } else if (!inspected.data && held) {
            held = false;
          } else if (inspected.data) {
            const labels = inspected.data.Config?.Labels ?? {};

            if (
              !inspected.data.Id ||
              labels['com.docker.compose.project'] !== composeProject ||
              labels['dev.ace.operation'] !== operationLabel ||
              labels['dev.ace.standin'] !== 'true'
            ) {
              freed = false;
            } else {
              const removed = await cleanupDocker.command(
                ['rm', '--force', inspected.data.Id],
                deadline,
              );

              freed = removed.success && processSucceeded(removed.data);
            }
          }
        } catch {
          freed = false;
        }
      }
    }

    if (held) {
      return freed ? 'held' : 'refused';
    }

    if (!created?.success || creationFailed || !freed) {
      return 'refused';
    }

    if (createdSuccessfully && createdId) {
      return Date.now() < deadline ? 'again' : 'refused';
    }

    // Not pulled yet, or gone: the step's container cannot be told apart from one still coming.
    if (/no such image/i.test(created.data.stderr)) {
      await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

      return 'again';
    }

    if (!/already in use/i.test(created.data.stderr)) {
      return 'refused';
    }

    const inspected = await cleanupDocker.inspect('container', name, deadline);

    if (!inspected.success) {
      return 'refused';
    }

    // Taken, though no container has the name yet: Docker is still creating it.
    if (!inspected.data) {
      await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

      return 'again';
    }

    const labels = inspected.data.Config?.Labels ?? {};

    const owned =
      labels['com.docker.compose.project'] === composeProject &&
      labels['dev.ace.operation'] === operationLabel;

    if (!owned) {
      return 'refused';
    }

    if (inspected.data.State?.Status === 'removing') {
      await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

      return 'again';
    }

    if (!inspected.data.Id) {
      return 'refused';
    }

    const removal = await cleanupDocker.command(['rm', '--force', inspected.data.Id], deadline);

    if (!removal.success) {
      return 'refused';
    }

    if (!processSucceeded(removal.data)) {
      if (!removing.test(removal.data.stderr)) {
        return 'refused';
      }

      await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

      return 'again';
    }

    // The same list as removeOwnedContainers', which shards that end at once add to.
    const removed = (report.removedContainers as string[] | undefined) ?? [];
    report.removedContainers = removed;
    removed.push(inspected.data.Id ?? name);

    return 'again';
  }

  // Tries to hold the step's container name until it holds, is refused or claimDeadlineMs passes.
  async function claimName(
    composeProject: string,
    operationLabel: string,
    name: string,
    image: string,
  ): Promise<boolean> {
    const deadline = cleanupDeadline(operationLabel);
    let claim: 'held' | 'again' | 'refused' = 'again';

    while (claim === 'again' && Date.now() < deadline) {
      claim = await tryClaim(composeProject, operationLabel, name, image, deadline);
    }

    return claim === 'held';
  }

  async function runContainer(
    context: DerivedContext,
    invocation: Invocation,
    task: PlannedTask,
    environment: Record<string, string>,
    timeoutMs: number,
    { steps = live, operation: operationLabel = operationId, linePrefix, until }: StepOptions = {},
  ): Promise<OperationResult<void>> {
    const runOwner = (await owner)!;

    const labelArguments = Object.entries({
      ...generateOperationLabels(operationLabel),
      'dev.ace.owner': runOwner.path,
      'dev.ace.task': runTaskName,
    }).flatMap(([key, value]) => ['--label', `${key}=${value}`]);

    containers += 1;
    const name = `${context.composeProject}-${task.service}-${operationLabel}-${containers}`;

    const argv = [
      'run',
      '--rm',
      '--no-deps',
      ...(task.interactive ? [] : ['-T']),
      ...environmentArguments(environment),
      ...labelArguments,
      '--name',
      name,
      task.service,
      ...task.argv,
    ];

    cleanupDeadlines.delete(operationLabel);
    const watch = cleanupDocker.watchCreates(context.composeProject, operationLabel, name);
    let killedWithoutCreate = false;

    const onInterrupt = () => {
      killedWithoutCreate ||= !watch.id;
    };

    const beforeInterrupt = async (exited: Promise<unknown>) => {
      const deadline = cleanupDeadline(operationLabel);
      // Leave time for SIGTERM/SIGKILL and ID-verified cleanup within the same bound.
      let timer: number | undefined;

      try {
        await Promise.race([
          watch.created.then(() => (watch.id ? undefined : exited)),
          exited,
          new Promise<void>((done) => {
            timer = setTimeout(done, Math.max(0, deadline - Date.now() - 6000));
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      // Do not submit a create until the daemon acknowledges its live events stream.
      const startupDeadline = Date.now() + cleanupTimeoutMs;
      let startupTimer: number | undefined;
      let subscribed = false;

      try {
        subscribed = await Promise.race([
          watch.ready,
          new Promise<boolean>((done) => {
            startupTimer = setTimeout(() => done(false), Math.max(0, startupDeadline - Date.now()));
          }),
        ]);
      } finally {
        clearTimeout(startupTimer);
      }

      if (!subscribed) {
        cleanupDeadlines.set(operationLabel, startupDeadline);
        report.cleanupComplete = false;
        report.cleanupPending = [...((report.cleanupPending as string[] | undefined) ?? []), name];

        return fail('cleanup_incomplete');
      }

      const result = await steps.compose.command(
        task.interactive
          ? {
              invocation,
              argv,
              stdin: 'inherit',
              output: 'inherit',
              timeoutMs: null,
              beforeInterrupt,
              onInterrupt,
            }
          : {
              invocation,
              argv,
              stream: true,
              timeoutMs,
              linePrefix,
              until,
              beforeInterrupt,
              onInterrupt,
            },
      );

      {
        let failure: OperationResult<void> = succeed(undefined);

        if (!result.success) {
          failure = result;
        } else if (!processSucceeded(result.data)) {
          failure = failWithDetails('task_failed', { stderr: '', exitCode: result.data.exitCode });
        }

        if (result.success && !processSucceeded(result.data)) {
          report.childExitCode = result.data.exitCode;
        }

        const image =
          invocation.model.services[task.service]?.image ??
          `${context.composeProject}-${task.service}`;

        let complete = false;

        try {
          const deadline = cleanupDeadline(operationLabel);
          complete = await removeOwnedContainers(context.composeProject, operationLabel);

          if (killedWithoutCreate && !watch.id) {
            // Killing a client can leave a submitted create in flight. Keep the confirmed live
            // subscription until the bound, and remove an ID that appears during that time.
            let timer: number | undefined;

            try {
              await Promise.race([
                watch.created,
                new Promise<void>((done) => {
                  timer = setTimeout(done, Math.max(0, deadline - Date.now()));
                }),
              ]);
            } finally {
              clearTimeout(timer);
            }
          }

          const exitedNaturally =
            result.success &&
            result.data.exitCode !== null &&
            !result.data.signal &&
            !result.data.cancelled &&
            !result.data.timedOut;

          // Only a reported pull failure before create proves that no create was submitted.
          // An ordinary natural exit can still leave a transport request in flight.
          const pullFailedBeforeCreate =
            exitedNaturally &&
            result.data.exitCode !== 0 &&
            !result.data.truncated &&
            (/^image pull failed$/i.test(result.data.stderr.trim()) ||
              /^[ \t]*(?:Image[ \t]+)?(\S+)[ \t]+Pulling[ \t]*\r?$[\s\S]*?^[ \t]*(?:Image[ \t]+)?\1[ \t]+Error[ \t]+[^\n]+/m.test(
                result.data.stderr,
              )) &&
            !/(?:^|\n)\s*Container\s+/.test(result.data.stderr);

          if (!watch.id && !killedWithoutCreate && !pullFailedBeforeCreate) {
            complete &&= await claimName(context.composeProject, operationLabel, name, image);
          }

          if (watch.id) {
            let removed = false;

            while (Date.now() < deadline) {
              const inspected = await cleanupDocker.inspect('container', watch.id, deadline);

              if (!inspected.success) {
                break;
              }

              if (!inspected.data) {
                removed = watch.destroyed;
                break;
              }

              const labels = inspected.data.Config?.Labels ?? {};

              if (
                inspected.data.Id !== watch.id ||
                inspected.data.Name !== `/${name}` ||
                labels['com.docker.compose.project'] !== context.composeProject ||
                labels['dev.ace.operation'] !== operationLabel
              ) {
                break;
              }

              const removal = await cleanupDocker.command(['rm', '--force', watch.id], deadline);

              if (!removal.success) {
                break;
              }

              if (processSucceeded(removal.data)) {
                removed = true;
                break;
              }

              if (!removing.test(removal.data.stderr)) {
                break;
              }

              await pause(Math.min(claimPauseMs, Math.max(0, deadline - Date.now())));
            }

            complete &&= removed;
          }

          if (killedWithoutCreate) {
            await pause(Math.max(0, deadline - Date.now()));
            complete = false;
          }

          complete &&= watch.healthy && Date.now() < deadline;
        } catch {
          complete = false;
          // A Docker exception is no proof that the container or its name holder is gone.
        } finally {
          const observed = await watch.stop(
            Math.max(Date.now() + 1000, cleanupDeadlines.get(operationLabel) ?? 0),
          );

          complete &&= observed;
        }

        if (complete) {
          return failure;
        }

        report.cleanupComplete = false;
        report.cleanupPending = [...((report.cleanupPending as string[] | undefined) ?? []), name];

        return failure.success
          ? fail('cleanup_incomplete')
          : { ...failure, errors: [...failure.errors, 'cleanup_incomplete'] };
      }
    } finally {
      await watch.stop(cleanupDeadlines.get(operationLabel));
    }
  }

  // The task's own environment: its files in order, then its inline values.
  async function taskEnvironment(
    context: DerivedContext,
    task: PlannedTask,
  ): Promise<OperationResult<Record<string, string>>> {
    const definition = context.manifest.tasks[task.id];
    const directory = environmentDirectory(context, task.id);

    const files = await loadEnvironmentFiles(
      definition.environmentFiles.map((file) => resolve(directory, file)),
    );

    if (!files.success) {
      return files;
    }

    return succeed(
      resolveTaskEnvironment({
        service: {},
        files: files.data,
        inline: definition.environment,
        bindings: {},
      }).overrides,
    );
  }

  async function runTask(
    context: DerivedContext,
    invocation: Invocation,
    task: PlannedTask,
    options: StepOptions = {},
  ): Promise<OperationResult<void>> {
    const definition = context.manifest.tasks[task.id];
    const timeoutMs = definition.timeoutSeconds * 1000;
    const environment = await taskEnvironment(context, task);

    if (!environment.success) {
      return environment;
    }

    const cpus = definition.parallel?.cpus ?? definition.cpus;

    const variables = {
      ...environment.data,
      ...options.environment,
      ...(cpus === undefined ? {} : { ACE_TASK_CPUS: String(Math.max(1, Math.floor(cpus))) }),
    };

    if (task.mode === 'exec') {
      return (options.steps ?? live).Exec.execute({
        invocation,
        composeProject: context.composeProject,
        service: task.service,
        argv: task.argv,
        environment: variables,
        interactive: task.interactive,
        timeoutMs,
        linePrefix: options.linePrefix,
        until: options.until,
      });
    }

    // Shards already have their per-shard override. Ordinary run tasks need the same limits,
    // isolated from the invocation used to start prerequisites and long-running services.
    if (cpus === undefined || definition.parallel) {
      return runContainer(context, invocation, task, variables, timeoutMs, options);
    }

    const folder = await Deno.makeTempDir({
      dir: (shardHost ?? defaultShardHost()).temporaryFolder,
      prefix: 'ace-task-limits-',
    }).catch(onSystemError(null));

    if (!folder) {
      return fail('task_limits_unwritable');
    }

    try {
      const limits = await writeShardLimits({
        directory: folder,
        service: task.service,
        cpus,
        memoryBytes: definition.memoryBytes ?? null,
      }).catch(onSystemError(null));

      if (!limits) {
        return fail('task_limits_unwritable');
      }

      return await runContainer(
        context,
        { ...invocation, prefix: [...invocation.prefix, ...limits.composeArguments] },
        task,
        variables,
        timeoutMs,
        options,
      );
    } finally {
      await Deno.remove(folder, { recursive: true }).catch(() => {});
    }
  }

  // A step that declares cpus holds them from the machine's pool while it runs, waiting first while
  // other runs hold too much; its timeout starts once it holds them.
  async function holdSlots(
    context: DerivedContext,
    task: PlannedTask,
    waits: boolean,
  ): Promise<OperationResult<{ waitedMs: number; release: () => Promise<void> }>> {
    const definition = context.manifest.tasks[task.id];
    const cpus = definition.cpus!;
    const memoryBytes = definition.memoryBytes ?? null;
    const host = shardHost ?? defaultShardHost();
    const engine = await engineCapacity(cleanupDocker);

    if (!engine.success) {
      return engine;
    }

    const pool = await attempt(trace, async () => hostCapacity(engine.data));

    if (!pool.success) {
      return pool;
    }

    const capacity = pool.data;
    const started = performance.now();

    const lease = await attempt(trace, () =>
      acquireSlots(host.slotsDir, {
        cpus,
        ...(memoryBytes === null ? {} : { memoryBytes }),
        capacity: {
          cpus: capacity.cpus,
          ...(memoryBytes === null ? {} : { memoryBytes: capacity.memoryBytes }),
        },
        signal: host.signal,
        owner: { stack: context.composeProject, task: task.id },
        wait: waits,
        onWait: (others, holders) =>
          host.notice(
            `[${task.id}] ${describeWait(others, holders, capacity, memoryBytes !== null)}`,
          ),
      }),
    );

    if (!lease.success) {
      return lease.errors.includes('slot_wait_cancelled') ? fail('operation_cancelled') : lease;
    }

    const waitedMs = Math.round(performance.now() - started);

    if (lease.data.waitedMs) {
      host.notice(`[${task.id}] got a machine slot after ${Math.round(waitedMs / 1000)}s`);
    }

    return succeed({ waitedMs: lease.data.waitedMs ? waitedMs : 0, release: lease.data.release });
  }

  // A task with a parallel block runs as `count` shards at once, each in a one-off
  // container with its own limits, between its shard setup and teardown. Every shard runs to its
  // end whatever the others do; a cancel or the task's one deadline ends them all and the
  // teardowns still run, each under its own timeout.
  async function runShards(
    context: DerivedContext,
    invocation: Invocation,
    planned: TaskPlan,
    task: PlannedTask,
    flag: number | undefined,
    forwarded: string[],
    waits: boolean,
  ): Promise<OperationResult<ShardRun>> {
    const parallel = task.parallel!;
    const host = shardHost ?? defaultShardHost();
    const timeoutMs = context.manifest.tasks[task.id].timeoutSeconds * 1000;
    const { slotsDir } = host;
    const { cpus, memoryBytes } = parallel;
    const engine = await engineCapacity(cleanupDocker);

    if (!engine.success) {
      return engine;
    }

    const pool = await attempt(trace, async () => hostCapacity(engine.data));

    if (!pool.success) {
      return pool;
    }

    const capacity = pool.data;

    if (
      waits &&
      (cpus > capacity.cpus || (memoryBytes !== null && memoryBytes > capacity.memoryBytes))
    ) {
      return fail('slot_request_exceeds_capacity');
    }

    const held = await readHeld(slotsDir).catch(() => null);

    if (!held) {
      return fail('slot_pool_unusable');
    }

    const { count, choice } = chooseShards({ parallel, flag, forwarded, capacity, held });
    const started = performance.now();
    const results: ShardResult[] = [];

    const run: ShardRun = {
      task: task.id,
      count,
      choice,
      cpus,
      memoryBytes,
      durationMs: 0,
      results,
    };

    report.shards = run;
    host.notice(shardHeader(task.id, count, choice, memoryBytes));

    const folder = await Deno.makeTempDir({
      dir: host.temporaryFolder,
      prefix: 'ace-shards-',
    }).catch(() => null);

    if (!folder) {
      return fail('shard_limits_unwritable');
    }

    // Each shard's deadline starts once it holds its slots: a shard waiting for other runs, maybe
    // other projects', has not started its work. A cancel ends every shard, waiting or not.
    const cancelled = host.signal ?? new AbortController().signal;

    // A step its deadline ended reads as cancelled; it ran out of time.
    const ranOut = (step: OperationResult<void>, deadline: AbortSignal): OperationResult<void> =>
      !step.success &&
      deadline.aborted &&
      !cancelled.aborted &&
      step.errors.includes('operation_cancelled')
        ? {
            ...step,
            errors: step.errors.map((error) =>
              error === 'operation_cancelled' ? 'operation_timeout' : error,
            ),
          }
        : step;

    const slotCapacity = {
      cpus: capacity.cpus,
      ...(memoryBytes === null ? {} : { memoryBytes: capacity.memoryBytes }),
    };

    async function runShard(shard: number): Promise<ShardResult> {
      const tag = `${shard}/${count}`;
      const waitStarted = performance.now();

      const lease = await attempt(trace, () =>
        acquireSlots(slotsDir, {
          cpus,
          ...(memoryBytes === null ? {} : { memoryBytes }),
          capacity: slotCapacity,
          signal: cancelled,
          owner: { stack: context.composeProject, task: task.id, shard, shards: count },
          wait: waits,
          onWait: (others, holders) =>
            host.notice(
              `[${tag}] ${describeWait(others, holders, capacity, memoryBytes !== null)}`,
            ),
        }),
      );

      const slotWaitMs = Math.round(performance.now() - waitStarted);

      // A shard that never got its slots never started, so it has nothing to tear down.
      if (!lease.success) {
        const result = lease.errors.includes('slot_wait_cancelled') ? 'cancelled' : 'failed';

        return { shard, result, exitCode: null, durationMs: 0, slotWaitMs, errors: lease.errors };
      }

      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutMs);
      const shardStarted = performance.now();
      const environment = { ACE_SHARD: String(shard), ACE_SHARDS: String(count) };

      // The shards' one-off containers run side by side in one Compose project, so Compose would
      // warn that each sees the others as orphans.
      const shardInvocation = {
        ...invocation,
        environment: { ...invocation.environment, COMPOSE_IGNORE_ORPHANS: 'true' },
      };

      const step = (name: string | null): StepOptions => ({
        environment,
        operation: `${operationId}-${shard}${name ? `-${name}` : ''}`,
        linePrefix: `[${tag}${name ? ` ${name}` : ''}] `,
        until: AbortSignal.any([cancelled, deadline.signal]),
      });

      try {
        const setup = planned.shardSetup
          ? ranOut(
              await runTask(context, shardInvocation, planned.shardSetup, step('setup')),
              deadline.signal,
            )
          : succeed(undefined);

        let ran: OperationResult<void> | null = null;

        if (setup.success) {
          const limits = await writeShardLimits({
            directory: folder!,
            service: task.service,
            cpus,
            memoryBytes,
          }).catch(() => null);

          if (!limits) {
            ran = fail('shard_limits_unwritable');
          } else {
            try {
              const limited = {
                ...shardInvocation,
                prefix: [...invocation.prefix, ...limits.composeArguments],
              };

              ran = ranOut(await runTask(context, limited, task, step(null)), deadline.signal);
            } finally {
              await limits.remove().catch(() => {});
            }
          }
        }

        const teardown = planned.shardTeardown
          ? await runTask(context, shardInvocation, planned.shardTeardown, {
              ...step('teardown'),
              steps: lasting,
              until: undefined,
            })
          : succeed(undefined);

        return {
          shard,
          ...shardOutcome(setup, ran, teardown),
          durationMs: Math.round(performance.now() - shardStarted),
          slotWaitMs,
        };
      } finally {
        clearTimeout(timer);
        await lease.data.release();
      }
    }

    try {
      const shards = Array.from({ length: count }, (_, index) => index + 1);

      results.push(...(await Promise.all(shards.map(runShard))));
    } finally {
      run.durationMs = Math.round(performance.now() - started);
      await Deno.remove(folder, { recursive: true }).catch(() => {});
    }

    // Once every teardown has run, the steps of each ended shard are looked for once more.
    const ended = results.filter(({ result }) => result === 'cancelled' || result === 'timed_out');

    const labelsOf = (shard: number) =>
      ['-setup', '', '-teardown'].map((step) => `${operationId}-${shard}${step}`);

    const incomplete = ended.length
      ? await sweep(
          context.composeProject,
          ended.flatMap(({ shard }) => labelsOf(shard)),
        )
      : new Set<string>();

    for (const { shard, errors } of ended) {
      if (
        labelsOf(shard).some((label) => incomplete.has(label)) &&
        !errors.includes('cleanup_incomplete')
      ) {
        errors.push('cleanup_incomplete');
      }
    }

    const failed = results.filter(({ result }) => result !== 'ok');

    if (!failed.length) {
      return succeed(run);
    }

    const errors = results.flatMap((result) => result.errors);
    report.childExitCode = failed.find(({ exitCode }) => exitCode !== null)?.exitCode ?? null;

    if (errors.includes('cleanup_incomplete')) {
      report.cleanupComplete = false;
    }

    const said: Record<string, ShardResult['result']> = {
      operation_cancelled: 'cancelled',
      operation_timeout: 'timed_out',
    };

    return fail(
      'task_shard_failed',
      ...['operation_cancelled', 'operation_timeout', 'cleanup_incomplete'].filter(
        (error) => errors.includes(error) || failed.some(({ result }) => result === said[error]),
      ),
    );
  }

  // A dependsOn task failed before any shard started: the run still fails as a shard run, and says
  // how many shards it would have run when that was known without asking the engine.
  function notStarted(
    task: PlannedTask,
    dependency: string,
    flag: number | undefined,
    forwarded: string[],
    failure: Failure,
  ): OperationResult<never> {
    const parallel = task.parallel!;
    const none = { cpus: 0, memoryBytes: 0 };

    const known =
      flag !== undefined || forwarded.length || parallel.shards !== 'auto'
        ? chooseShards({ parallel, flag, forwarded, capacity: none, held: none })
        : null;

    const run: ShardRun = {
      task: task.id,
      count: known?.count ?? null,
      choice: known?.choice ?? null,
      cpus: parallel.cpus,
      memoryBytes: parallel.memoryBytes,
      durationMs: 0,
      results: [],
      notStarted: { reason: 'dependency_failed', task: dependency },
    };

    report.shards = run;

    return { ...failure, errors: ['task_shard_failed', ...failure.errors] };
  }

  return operation<RunInput, RunOutput>('Tasks.Run', trace, async (input) => {
    runTaskName = input.task;

    try {
      const errors = validate(input);

      if (errors.length) {
        return fail(...errors);
      }

      const { context, task, forwarded, shards } = input;
      const waits = input.wait ?? true;
      const slotWaits: SlotWait[] = [];
      const prepared = await attempt(trace, () => compose.prepare({ context }));

      if (!prepared.success) {
        return prepared;
      }

      const invocation = prepared.data;
      const planned = planTask(context.manifest, invocation.model, task, forwarded);

      if (!planned.success) {
        return planned;
      }

      const order = planned.data.tasks.map((entry) => entry.id);
      const completed: string[] = [];
      report.task = task;
      report.order = order;
      report.completed = completed;
      report.halted = order;
      report.cleanupComplete = true;

      await withRunAdmission(context.composeProject, async () => {
        owner = openRunOwner({ project: context.composeProject, task, cancel });
        await owner;
      });

      const recovered = await attempt(trace, () =>
        removeStandins(cleanupDocker, context.composeProject, report),
      );

      if (!recovered.success) {
        return recovered;
      }

      const recoveredRuns = await attempt(trace, () =>
        recoverTaskRuns(cleanupDocker, context.composeProject, report),
      );

      if (!recoveredRuns.success) {
        return recoveredRuns;
      }

      const started = await startPrerequisites(context, invocation, planned.data, waits);

      if (!started.success) {
        return started;
      }

      const built = started.data.length ? { builds: started.data } : {};

      for (const entry of planned.data.tasks) {
        if (entry.id === task && entry.parallel) {
          const sharded = await runShards(
            context,
            invocation,
            planned.data,
            entry,
            shards,
            forwarded,
            waits,
          );

          if (!sharded.success) {
            report.halted = [];

            return sharded;
          }

          completed.push(entry.id);
          report.halted = [];

          return succeed({
            task,
            completed,
            shards: sharded.data,
            ...(slotWaits.length ? { slotWaits } : {}),
            ...built,
          });
        }

        const held =
          context.manifest.tasks[entry.id].cpus === undefined
            ? null
            : await holdSlots(context, entry, waits);

        if (held && !held.success) {
          report.halted = order.slice(order.indexOf(entry.id));

          const target = planned.data.tasks.find(({ id }) => id === task);

          return target?.parallel ? notStarted(target, entry.id, shards, forwarded, held) : held;
        }

        if (held) {
          slotWaits.push({ task: entry.id, waitedMs: held.data.waitedMs });
          report.slotWaits = slotWaits;
        }

        let ran: OperationResult<void>;

        try {
          ran = await runTask(context, invocation, entry);
        } finally {
          await held?.data.release();
        }

        if (!ran.success) {
          report.halted = order.slice(order.indexOf(entry.id) + 1);

          // Every step of a plain run carries the run's own label, so one look finds them all.
          const swept =
            entry.mode === 'run'
              ? await sweep(context.composeProject, [operationId])
              : new Set<string>();

          const result =
            swept.size && !ran.errors.includes('cleanup_incomplete')
              ? { ...ran, errors: [...ran.errors, 'cleanup_incomplete'] }
              : ran;

          if (swept.size) {
            report.cleanupComplete = false;
          }

          const target = planned.data.tasks.find(({ id }) => id === task);

          return target?.parallel
            ? notStarted(target, entry.id, shards, forwarded, result)
            : result;
        }

        completed.push(entry.id);
      }

      report.halted = [];

      return succeed({ task, completed, ...(slotWaits.length ? { slotWaits } : {}), ...built });
    } finally {
      await (await owner)?.close(report.cleanupComplete !== true);
      owner = undefined;
    }
  });
}
