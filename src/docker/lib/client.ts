import { z } from 'zod';
import { reject, Rejection, rejectTool } from '@/core/operation.ts';
import {
  DockerReadCaptureBytes,
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process/request.ts';
import { runDocker } from '@/infrastructure/process/supervisor.ts';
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
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Output Ace cannot read keeps what Docker said, so the user can see what it printed.
export function unreadable(output: ProcessOutcome): never {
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
  ended: () => void;
  decoder: TextDecoder;
  name: string;
  labels: Record<string, string>;
  without: Record<string, string>;
};

// Watches the daemon for the creation and the destruction of the container with this name that
// carries every one of these labels.
function watchCreates(
  deps: DockerDependencies,
  name: string,
  labels: Record<string, string>,
  // A container that carries any of these is somebody else's and is not the one watched.
  without: Record<string, string> = {},
) {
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
    ended: () => {},
    decoder: new TextDecoder(),
    name,
    labels,
    without,
  };

  const ready = new Promise<boolean>((resolve) => {
    state.acknowledge = resolve;
  });

  const created = new Promise<void>((resolve) => {
    state.observed = resolve;
  });

  // Settles when the container's destruction is seen, or when the watch can no longer see it.
  const gone = new Promise<void>((resolve) => {
    state.ended = resolve;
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
          label: Object.entries(labels).map(([key, value]) => `${key}=${value}`),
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
    gone,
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
        Object.entries(current.labels).every(([key, value]) => attributes[key] === value) &&
        Object.entries(current.without).every(([key, value]) => attributes[key] !== value) &&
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
          current.ended();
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
  current.ended();
}

function watchFailed(state: WatchState): void {
  const current = state;
  current.healthy = false;
  current.acknowledge(false);
  current.observed();
  current.ended();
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

export function createDockerInspection(input: { docker: Docker; signal: AbortSignal }) {
  const { docker, signal } = input;

  const deps = { docker };

  return {
    docker,
    signal,
    listByLabel: (...args: Tail<Parameters<typeof listByLabel>>) => listByLabel(deps, ...args),
  };
}

async function listByLabel(
  { docker }: { docker: Docker },
  kind: 'container' | 'volume' | 'network' | 'image',
  label: string,
): Promise<Inspection[]> {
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

export type DockerInspection = ReturnType<typeof createDockerInspection>;
