import { z } from 'zod';
import { reject, Rejection, rejectTool } from '@/core/operation.ts';
import {
  DockerReadCaptureBytes,
  hostEnvironment,
  runDocker,
  processSucceeded,
  type ProcessRunner,
  type ProcessOutcome,
} from '@/infrastructure/process.ts';
import { createChunkedDecoder } from '@/infrastructure/httpChunks.ts';
import { rejectWithOutput } from '@/infrastructure/rejection.ts';

const InspectionSchema = z.array(
  z
    .object({
      Id: z.string().optional(),
      Name: z.string().optional(),
      Labels: z.record(z.string(), z.string()).nullable().optional(),
      // When Docker made a volume (`CreatedAt`) or a network (`Created`).
      CreatedAt: z.string().optional(),
      Created: z.string().optional(),
      RepoTags: z.array(z.string()).nullable().optional(),
      Config: z
        .object({
          Labels: z.record(z.string(), z.string()).nullable().optional(),
        })
        .passthrough()
        .optional(),
      State: z
        .object({
          Status: z.string(),
          ExitCode: z.number(),
          Health: z.object({ Status: z.string() }).passthrough().optional(),
        })
        .passthrough()
        .optional(),
      // The networks a container is connected to, by name.
      NetworkSettings: z
        .object({ Networks: z.record(z.string(), z.unknown()).nullable().optional() })
        .passthrough()
        .optional(),
      Mounts: z
        .array(
          z
            .object({
              Type: z.string().optional(),
              Source: z.string().optional(),
              Destination: z.string().optional(),
            })
            .passthrough(),
        )
        .nullable()
        .optional(),
    })
    .passthrough(),
);

// `docker inspect` prints every field of an object, which for a container with a large environment
// is far beyond the output Ace captures. Ace asks for the fields it reads and nothing else.
const inspectTemplates = {
  container:
    '[{"Id":{{json .Id}},"Name":{{json .Name}},"Config":{"Labels":{{json .Config.Labels}}},' +
    '"HostConfig":{"PortBindings":{{json .HostConfig.PortBindings}}},' +
    '"NetworkSettings":{"Networks":{{json .NetworkSettings.Networks}}},' +
    '"Mounts":{{json .Mounts}},' +
    '"State":{"Status":{{json .State.Status}},"ExitCode":{{json .State.ExitCode}}' +
    '{{with index .State "Health"}},"Health":{"Status":{{json .Status}}}{{end}}}}]',
  network:
    '[{"Id":{{json .Id}},"Name":{{json .Name}},"Labels":{{json .Labels}},"Created":{{json .Created}}}]',
  volume: '[{"Name":{{json .Name}},"Labels":{{json .Labels}},"CreatedAt":{{json .CreatedAt}}}]',
  // Docker leaves `Labels` out of an image without any, and `.Config.Labels` then fails the whole
  // template; `index` reads a missing key as null.
  image:
    '[{"Id":{{json .Id}},"RepoTags":{{json .RepoTags}},' +
    '"Config":{"Labels":{{json (index .Config "Labels")}}}}]',
};

export type Inspection = z.infer<typeof InspectionSchema>[number];

// What a JSON text holds; undefined when it is not JSON, which no schema here accepts.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Output Ace cannot read keeps what Docker said, so the user can see what it printed.
function unreadable(output: ProcessOutcome): never {
  return rejectWithOutput(
    'docker_output_invalid',
    { stderr: output.stderr, exitCode: output.exitCode },
    'docker',
  );
}

// The status line and transfer encoding of an HTTP response head (without its final blank line).
function readResponseHead(text: string): { ok: boolean; transferEncoding: string } {
  const [status = '', ...fields] = text.split('\r\n');
  const encoding = fields.find((field) => /^transfer-encoding:/i.test(field));

  return {
    ok: /^HTTP\/1\.[01] 200 /.test(status),
    transferEncoding:
      encoding
        ?.slice(encoding.indexOf(':') + 1)
        .trim()
        .toLowerCase() ?? '',
  };
}

// A process that could not be run is a rejection; a caller that reads it later keeps it as a value.
function rejectionOf(error: unknown): Rejection {
  if (error instanceof Rejection) {
    return error;
  }

  throw error;
}

export function createDocker({ runner, signal }: { runner: ProcessRunner; signal: AbortSignal }) {
  const deps = { runner, signal, environment: hostEnvironment() };

  return {
    command: (...args: Tail<Parameters<typeof command>>) => command(deps, ...args),
    inspect: (...args: Tail<Parameters<typeof inspect>>) => inspect(deps, ...args),
    watchCreates: (...args: Tail<Parameters<typeof watchCreates>>) => watchCreates(deps, ...args),
  };
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
type DockerDependencies = {
  runner: ProcessRunner;
  signal: AbortSignal;
  environment: Record<string, string>;
};

// The HTTP response headers confirm a live subscription before the producer starts.
// dial-stdio uses the same Docker context/host/TLS transport as Compose.
type WatchState = {
  controller: AbortController;
  healthy: boolean;
  stopping: boolean;
  id: string | undefined;
  pending: string;
  head: Uint8Array;
  body: ((bytes: Uint8Array) => Uint8Array | null) | undefined;
  destroyed: boolean;
  acknowledge: (ready: boolean) => void;
  observed: () => void;
  decoder: TextDecoder;
  name: string;
  operation: string;
  project: string;
};

function watchCreates(deps: DockerDependencies, project: string, operation: string, name: string) {
  const { runner, environment } = deps;

  const state: WatchState = {
    controller: new AbortController(),
    healthy: true,
    stopping: false,
    id: undefined,
    pending: '',
    head: new Uint8Array(0),
    body: undefined,
    destroyed: false,
    acknowledge: () => {},
    observed: () => {},
    decoder: new TextDecoder(),
    name,
    operation,
    project,
  };

  const ready = new Promise<boolean>((resolve) => {
    state.acknowledge = resolve;
  });

  const created = new Promise<void>((resolve) => {
    state.observed = resolve;
  });

  const finished = runDocker(runner, {
    argv: ['system', 'dial-stdio'],
    cwd: Deno.cwd(),
    env: environment,
    stdin: new TextEncoder().encode(
      `GET /events?filters=${encodeURIComponent(
        JSON.stringify({
          type: ['container'],
          event: ['create', 'destroy'],
          container: [name],
          label: [`dev.ace.operation=${operation}`, `com.docker.compose.project=${project}`],
        }),
      )} HTTP/1.0\r\nHost: docker\r\n\r\n`,
    ),
    output: 'capture',
    timeoutMs: null,
    terminationGraceMs: 0,
    signal: state.controller.signal,
    onOutput: receiveWatchOutput.bind(null, state),
  }).then(watchFinished.bind(null, state), watchFailed.bind(null, state));

  return {
    created,
    ready,
    get destroyed() {
      return state.destroyed;
    },
    get id() {
      return state.id;
    },
    get healthy() {
      return state.healthy;
    },
    stop: (deadline?: number) => stopWatch(state, finished, deadline),
  };
}

function receiveWatchOutput(
  state: WatchState,
  bytes: Uint8Array,
  source: 'stdout' | 'stderr',
): void {
  const current = state;

  if (source !== 'stdout') {
    return;
  }

  let received = bytes;

  if (!current.body) {
    current.head = new Uint8Array([...current.head, ...bytes]);
    const end = new TextDecoder('latin1').decode(current.head).indexOf('\r\n\r\n');

    if (end < 0) {
      if (current.head.length > 16384) {
        current.healthy = false;
        current.acknowledge(false);
        current.controller.abort();
      }

      return;
    }

    const response = readResponseHead(
      new TextDecoder('latin1').decode(current.head.subarray(0, end)),
    );

    // Some daemons answer an HTTP/1.0 request with a chunked HTTP/1.1 response.
    current.healthy &&= response.ok && ['', 'chunked'].includes(response.transferEncoding);
    current.acknowledge(current.healthy);
    received = current.head.subarray(end + 4);
    current.head = new Uint8Array(0);

    if (!current.healthy) {
      current.controller.abort();

      return;
    }

    current.body =
      response.transferEncoding === 'chunked' ? createChunkedDecoder() : (data) => data;
  }

  const data = current.body(received);

  if (data === null) {
    current.healthy = false;
    current.observed();
    current.controller.abort();

    return;
  }

  current.pending += current.decoder.decode(data, { stream: true });

  const lines = current.pending.split('\n');
  current.pending = lines.pop()!;

  for (const line of lines.filter((entry) => entry.trim())) {
    try {
      const event = JSON.parse(line);
      const attributes = event.Actor?.Attributes;

      if (
        (event.Action === 'create' || event.Action === 'destroy') &&
        attributes?.name === current.name &&
        attributes['dev.ace.operation'] === current.operation &&
        attributes['com.docker.compose.project'] === current.project &&
        attributes['dev.ace.standin'] !== 'true' &&
        typeof event.Actor.ID === 'string' &&
        event.Actor.ID
      ) {
        if (event.Action === 'create') {
          if (current.id && current.id !== event.Actor.ID) {
            current.healthy = false;
          }

          current.id = event.Actor.ID;
          current.observed();
        } else if (event.Actor.ID === current.id) {
          current.destroyed = true;
        }
      }
    } catch {
      current.healthy = false;
      current.acknowledge(false);
      current.observed();
    }
  }
}

function watchFinished(state: WatchState, outcome: ProcessOutcome): void {
  const current = state;

  if (!current.stopping || (!outcome.cancelled && !processSucceeded(outcome))) {
    current.healthy = false;
  }

  current.acknowledge(false);
  current.observed();
}

function watchFailed(state: WatchState): void {
  const current = state;
  current.healthy = false;
  current.acknowledge(false);
  current.observed();
}

async function stopWatch(
  state: WatchState,
  finished: Promise<void>,
  deadline = Date.now() + 20000,
): Promise<boolean> {
  const current = state;
  current.stopping = true;
  current.controller.abort();
  current.acknowledge(false);
  let timer: number | undefined;

  try {
    const stopped = await Promise.race([
      finished.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
      }),
    ]);

    current.healthy &&= stopped;
  } finally {
    clearTimeout(timer);
  }

  return current.healthy && !current.pending.trim();
}

async function command(
  deps: DockerDependencies,
  argv: string[],
  deadline?: number,
): Promise<ProcessOutcome> {
  const { runner, signal, environment } = deps;

  const remaining = deadline === undefined ? 30000 : deadline - Date.now();

  if (remaining <= 0) {
    reject('operation_timeout');
  }

  const controller = new AbortController();

  const childSignal =
    deadline === undefined ? signal : AbortSignal.any([signal, controller.signal]);

  const timeout: CommandTimeout = { timer: undefined, controller, deadline, remaining };
  const expired = new Promise<null>(startCommandTimeout.bind(null, timeout));

  let result: ProcessOutcome | Rejection | null;

  try {
    result = await Promise.race([
      runDocker(runner, {
        argv,
        cwd: Deno.cwd(),
        env: environment,
        stdin: 'closed',
        output: 'capture',
        captureBytes: DockerReadCaptureBytes,
        timeoutMs: remaining,
        signal: childSignal,
      }).catch(rejectionOf),
      expired,
    ]);
  } finally {
    clearTimeout(timeout.timer);
  }

  if (deadline !== undefined && Date.now() >= deadline) {
    controller.abort();

    reject('operation_timeout');
  }

  if (result === null) {
    reject('operation_timeout');
  }

  if (result instanceof Rejection) {
    throw result;
  }

  const outcome = result;

  if (outcome.cancelled) {
    reject('operation_cancelled');
  }

  if (outcome.timedOut) {
    reject('operation_timeout');
  }

  return outcome.truncated ? unreadable(outcome) : outcome;
}

type CommandTimeout = {
  timer: ReturnType<typeof setTimeout> | undefined;
  controller: AbortController;
  deadline: number | undefined;
  remaining: number;
};

function startCommandTimeout(timeout: CommandTimeout, done: (value: null) => void): void {
  const state = timeout;

  if (state.deadline !== undefined) {
    state.timer = setTimeout(expireCommand.bind(null, state.controller, done), state.remaining);
  }
}

function expireCommand(controller: AbortController, done: (value: null) => void): void {
  controller.abort();
  done(null);
}

async function inspect(
  deps: DockerDependencies,
  kind: 'container' | 'volume' | 'network' | 'image',
  id: string,
  deadline?: number,
): Promise<Inspection | null> {
  const outcome = await command(
    deps,
    [kind, 'inspect', '--format', inspectTemplates[kind], id],
    deadline,
  );

  if (!processSucceeded(outcome)) {
    const missing =
      /no such (object|container|volume|network|image)|((?:object|container|volume|network|image) .+ not found)/i.test(
        outcome.stderr,
      );

    if (missing) {
      return null;
    }

    rejectTool('docker', 'docker_inspect_failed', outcome);
  }

  const parsed = InspectionSchema.safeParse(parseJson(outcome.stdout));

  return parsed.success && parsed.data.length === 1 ? parsed.data[0] : unreadable(outcome);
}

export type Docker = ReturnType<typeof createDocker>;

const CapacitySchema = z.strictObject({
  cpus: z.number().int().positive(),
  memoryBytes: z.number().int().positive(),
});

export type EngineCapacity = z.infer<typeof CapacitySchema>;

// The outcome of a Docker call whose refusal the caller lives with; null when Docker could not be
// run at all (the call raised a rejection).
export async function tryCommand(
  docker: Pick<Docker, 'command'>,
  argv: string[],
  deadline?: number,
): Promise<ProcessOutcome | null> {
  try {
    return await docker.command(argv, deadline);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

// What `docker inspect` found, with a refusal the caller lives with kept apart: `{ inspection }`
// holds the object or null when there is none; null is returned when Docker could not be run or
// refused (the call raised a rejection).
export async function tryInspect(
  docker: Pick<Docker, 'inspect'>,
  kind: 'container' | 'volume' | 'network' | 'image',
  id: string,
  deadline?: number,
): Promise<{ inspection: Inspection | null } | null> {
  try {
    return { inspection: await docker.inspect(kind, id, deadline) };
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

// The exit code a probe script uses for "this cannot work here", apart from a real failure.
export const probeUnavailableExit = 75;

// Runs a shell script in a throwaway container of `image` with the given volume mounts, as root,
// with no network: the image is one the stack already uses, so nothing is pulled. Exit 127 means
// the image lacks a tool the script needs; a script's own `probeUnavailableExit` gives
// `volume_reflink_unavailable`, for a probe whose failure only means another strategy is needed.
// Returns what the script printed.
export async function runHelperContainer(
  docker: Pick<Docker, 'command'>,
  options: { image: string; mounts: string[]; script: string; deadlineMs?: number },
): Promise<string> {
  const { image, mounts, script, deadlineMs = 60000 } = options;

  const result = await docker.command(
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      '0',
      '--entrypoint',
      'sh',
      ...mounts.flatMap((mount) => ['-v', mount]),
      image,
      '-c',
      script,
    ],
    Date.now() + deadlineMs,
  );

  if (result.exitCode === 127) {
    return reject('volume_copy_tool_missing');
  }

  if (result.exitCode === probeUnavailableExit) {
    return reject('volume_reflink_unavailable');
  }

  if (!processSucceeded(result)) {
    return rejectTool('docker', 'volume_copy_failed', result);
  }

  return result.stdout;
}

// An overlay volume over `base`, writing into `upper`: Docker's local driver mounts it each time
// a container uses the volume.
export async function createOverlayVolume(
  docker: Pick<Docker, 'command'>,
  target: string,
  base: string,
  upper: string,
  labels: Record<string, string>,
): Promise<void> {
  const lower = await volumeMountpoint(docker, base);
  const changes = await volumeMountpoint(docker, upper);

  await createVolume(docker, target, [
    '--driver',
    'local',
    '--opt',
    'type=overlay',
    '--opt',
    'device=overlay',
    '--opt',
    `o=lowerdir=${lower},upperdir=${changes}/upper,workdir=${changes}/work`,
    ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
  ]);
}

async function volumeMountpoint(docker: Pick<Docker, 'command'>, volume: string): Promise<string> {
  const inspected = await docker.command([
    'volume',
    'inspect',
    '--format',
    '{{.Mountpoint}}',
    volume,
  ]);

  const path = inspected.stdout.trim();

  return processSucceeded(inspected) && path.startsWith('/')
    ? path
    : rejectTool('docker', 'docker_inspect_failed', inspected);
}

export async function createVolume(
  docker: Pick<Docker, 'command'>,
  name: string,
  options: string[],
): Promise<void> {
  const created = await docker.command(['volume', 'create', ...options, name]);

  if (!processSucceeded(created)) {
    rejectTool('docker', 'volume_copy_failed', created);
  }
}

// Removes each volume, living with Docker's refusal of any of them.
export async function removeVolumes(docker: Pick<Docker, 'command'>, names: string[]) {
  for (const name of names) {
    await tryCommand(docker, ['volume', 'rm', name]);
  }
}

// The CPUs and memory of the Docker engine (its VM's on macOS), which is what shards share.
export async function engineCapacity(docker: Docker): Promise<EngineCapacity> {
  const outcome = await docker.command([
    'info',
    '--format',
    '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}}}',
  ]);

  if (!processSucceeded(outcome)) {
    rejectTool('docker', 'docker_info_failed', outcome);
  }

  const parsed = CapacitySchema.safeParse(parseJson(outcome.stdout));

  return parsed.success ? parsed.data : unreadable(outcome);
}

// Docker measures every volume on the machine for this: 17 s with 600 of them.
const volumeSizeDeadlineMs = 30000;

// What each volume takes on disk, as Docker words it (`1.2GB`), by volume name. Docker is asked
// once, and a volume it cannot say in time, or at all, is not in the map.
export async function volumeSizes(docker: Pick<Docker, 'command'>): Promise<Map<string, string>> {
  const outcome = await tryCommand(
    docker,
    [
      'system',
      'df',
      '--verbose',
      '--format',
      '{{range .Volumes}}{{.Name}}{{"\\t"}}{{.Size}}{{println}}{{end}}',
    ],
    Date.now() + volumeSizeDeadlineMs,
  );

  if (!outcome || !processSucceeded(outcome)) {
    return new Map();
  }

  return new Map(
    outcome.stdout
      .split('\n')
      .map((line) => line.trim().split('\t'))
      .filter(([, size]) => size && size !== 'N/A')
      .map(([name, size]) => [name, size]),
  );
}

export type Readiness = { state: 'ready' | 'unverified' | 'exited'; exitCode: number | null };

function classify(inspection: Inspection): {
  running: boolean;
  exitCode: number | null;
  health: 'healthy' | 'unhealthy' | 'starting' | 'none';
} {
  const state = inspection.State;

  return {
    running: state?.Status === 'running',
    exitCode: state?.ExitCode ?? null,
    health: (state?.Health?.Status as 'healthy' | 'unhealthy' | 'starting' | undefined) ?? 'none',
  };
}

type DelayState = {
  signal: AbortSignal;
  timer: ReturnType<typeof setTimeout>;
  resolve: () => void;
};

function delay(ms: number, waitSignal: AbortSignal): Promise<void> {
  if (ms <= 0 || waitSignal.aborted) {
    return Promise.resolve();
  }

  return new Promise(startDelay.bind(null, ms, waitSignal));
}

function startDelay(ms: number, signal: AbortSignal, resolve: () => void): void {
  const state: DelayState = { signal, timer: 0, resolve };
  const onAbort = abortDelay.bind(null, state);
  state.timer = setTimeout(finishDelay.bind(null, state, onAbort), ms);
  signal.addEventListener('abort', onAbort, { once: true });
}

function abortDelay(state: DelayState): void {
  clearTimeout(state.timer);
  state.resolve();
}

function finishDelay(state: DelayState, onAbort: () => void): void {
  state.signal.removeEventListener('abort', onAbort);
  state.resolve();
}

/**
 * Read-only, label-based inspection and bounded readiness waiting, built on
 * top of {@link createDocker}'s `command`/`inspect` rather than duplicating
 * subprocess plumbing.
 */
export function createDockerInspection(input: { docker: Docker; signal: AbortSignal }) {
  const { docker, signal } = input;

  const deps = { docker, signal };

  return {
    listByLabel: (...args: Tail<Parameters<typeof listByLabel>>) => listByLabel(deps, ...args),
    waitForReady: (...args: Tail<Parameters<typeof waitForReady>>) => waitForReady(deps, ...args),
  };
}

type DockerInspectionDependencies = { docker: Docker; signal: AbortSignal };

async function listByLabel(
  deps: DockerInspectionDependencies,
  kind: 'container' | 'volume' | 'network' | 'image',
  label: string,
): Promise<Inspection[]> {
  const { docker } = deps;

  const listArgv: Record<typeof kind, string[]> = {
    container: ['ps', '--all', '--quiet', '--filter', `label=${label}`],
    volume: ['volume', 'ls', '--quiet', '--filter', `label=${label}`],
    network: ['network', 'ls', '--quiet', '--filter', `label=${label}`],
    image: ['image', 'ls', '--quiet', '--no-trunc', '--filter', `label=${label}`],
  };

  const listed = await docker.command(listArgv[kind]);

  if (!processSucceeded(listed)) {
    rejectTool('docker', 'docker_inspect_failed', listed);
  }

  // An image with several tags is listed once per tag.
  const ids = [
    ...new Set(
      listed.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];

  const inspections: Inspection[] = [];

  for (const id of ids) {
    const inspected = await docker.inspect(kind, id);

    if (inspected) {
      inspections.push(inspected);
    }
  }

  return inspections;
}

async function waitForReady(
  deps: DockerInspectionDependencies,
  input: {
    containerId: string;
    expectation: 'daemon' | 'oneshot';
    timeoutMs?: number;
    pollIntervalMs?: number;
  },
): Promise<Readiness> {
  const { containerId, expectation, timeoutMs = 120000, pollIntervalMs = 500 } = input;

  const { docker, signal } = deps;

  const deadline = performance.now() + timeoutMs;

  // eslint-disable-next-line no-constant-condition -- bounded by the deadline check below
  while (true) {
    if (signal.aborted) {
      reject('operation_cancelled');
    }

    const inspected = await docker.inspect('container', containerId);

    if (inspected) {
      const status = classify(inspected);

      if (status.health === 'healthy') {
        return { state: 'ready', exitCode: status.exitCode };
      }

      if (status.health === 'unhealthy') {
        reject('readiness_unhealthy');
      }

      if (status.health === 'none') {
        if (expectation === 'oneshot' && !status.running) {
          return status.exitCode === 0
            ? { state: 'exited', exitCode: status.exitCode }
            : reject('task_failed');
        }

        if (expectation === 'daemon' && status.running) {
          return { state: 'unverified', exitCode: status.exitCode };
        }
      }
    }

    const remaining = deadline - performance.now();

    if (remaining <= 0) {
      reject('readiness_timeout');
    }

    await delay(Math.min(pollIntervalMs, remaining), signal);

    if (performance.now() >= deadline) {
      reject('readiness_timeout');
    }
  }
}

export type DockerInspection = ReturnType<typeof createDockerInspection>;
