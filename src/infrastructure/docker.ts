import { z } from 'zod';
import { reject, Rejection, rejectTool } from '@/core/operation.ts';
import {
  DockerReadCaptureBytes,
  hostEnvironment,
  runDocker,
  processSucceeded,
  type ProcessRunner,
  type ProcessOutcome,
} from './process.ts';
import { createChunkedDecoder } from './http-chunks.ts';
import { rejectWithOutput } from './rejection.ts';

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
    })
    .passthrough(),
);

// `docker inspect` prints every field of an object, which for a container with a large environment
// is far beyond the output Ace captures. Ace asks for the fields it reads and nothing else.
const inspectTemplates = {
  container:
    '[{"Id":{{json .Id}},"Name":{{json .Name}},"Config":{"Labels":{{json .Config.Labels}}},' +
    '"HostConfig":{"PortBindings":{{json .HostConfig.PortBindings}}},' +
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
  const environment = hostEnvironment();

  // The HTTP response headers confirm a live subscription before the producer starts.
  // dial-stdio uses the same Docker context/host/TLS transport as Compose.
  function watchCreates(project: string, operation: string, name: string) {
    const controller = new AbortController();
    let healthy = true;
    let stopping = false;
    let id: string | undefined;
    let pending = '';
    let head: Uint8Array = new Uint8Array(0);
    let body: ((bytes: Uint8Array) => Uint8Array | null) | undefined;
    let destroyed = false;
    let acknowledge!: (ready: boolean) => void;

    const ready = new Promise<boolean>((resolve) => {
      acknowledge = resolve;
    });

    const decoder = new TextDecoder();
    let observed!: () => void;

    const created = new Promise<void>((resolve) => {
      observed = resolve;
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
      signal: controller.signal,
      onOutput(bytes, source) {
        if (source !== 'stdout') {
          return;
        }

        let received = bytes;

        if (!body) {
          head = new Uint8Array([...head, ...bytes]);
          const end = new TextDecoder('latin1').decode(head).indexOf('\r\n\r\n');

          if (end < 0) {
            if (head.length > 16384) {
              healthy = false;
              acknowledge(false);
              controller.abort();
            }

            return;
          }

          const response = readResponseHead(
            new TextDecoder('latin1').decode(head.subarray(0, end)),
          );

          // Some daemons answer an HTTP/1.0 request with a chunked HTTP/1.1 response.
          healthy &&= response.ok && ['', 'chunked'].includes(response.transferEncoding);
          acknowledge(healthy);
          received = head.subarray(end + 4);
          head = new Uint8Array(0);

          if (!healthy) {
            controller.abort();

            return;
          }

          body = response.transferEncoding === 'chunked' ? createChunkedDecoder() : (data) => data;
        }

        const data = body(received);

        if (data === null) {
          healthy = false;
          observed();
          controller.abort();

          return;
        }

        pending += decoder.decode(data, { stream: true });

        const lines = pending.split('\n');
        pending = lines.pop()!;

        for (const line of lines.filter((entry) => entry.trim())) {
          try {
            const event = JSON.parse(line);
            const attributes = event.Actor?.Attributes;

            if (
              (event.Action === 'create' || event.Action === 'destroy') &&
              attributes?.name === name &&
              attributes['dev.ace.operation'] === operation &&
              attributes['com.docker.compose.project'] === project &&
              attributes['dev.ace.standin'] !== 'true' &&
              typeof event.Actor.ID === 'string' &&
              event.Actor.ID
            ) {
              if (event.Action === 'create') {
                if (id && id !== event.Actor.ID) {
                  healthy = false;
                }

                id = event.Actor.ID;
                observed();
              } else if (event.Actor.ID === id) {
                destroyed = true;
              }
            }
          } catch {
            healthy = false;
            acknowledge(false);
            observed();
          }
        }
      },
    }).then(
      (outcome) => {
        if (!stopping || (!outcome.cancelled && !processSucceeded(outcome))) {
          healthy = false;
        }

        acknowledge(false);
        observed();
      },
      () => {
        healthy = false;
        acknowledge(false);
        observed();
      },
    );

    return {
      created,
      ready,
      get destroyed() {
        return destroyed;
      },
      get id() {
        return id;
      },
      get healthy() {
        return healthy;
      },
      async stop(deadline = Date.now() + 20000) {
        stopping = true;
        controller.abort();
        acknowledge(false);
        let timer: number | undefined;

        try {
          const stopped = await Promise.race([
            finished.then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
            }),
          ]);

          healthy &&= stopped;
        } finally {
          clearTimeout(timer);
        }

        return healthy && !pending.trim();
      },
    };
  }

  async function command(argv: string[], deadline?: number): Promise<ProcessOutcome> {
    const remaining = deadline === undefined ? 30000 : deadline - Date.now();

    if (remaining <= 0) {
      reject('operation_timeout');
    }

    const controller = new AbortController();

    const childSignal =
      deadline === undefined ? signal : AbortSignal.any([signal, controller.signal]);

    let timer: ReturnType<typeof setTimeout> | undefined;

    // Null when the deadline came before Docker answered.
    const expired = new Promise<null>((done) => {
      if (deadline !== undefined) {
        timer = setTimeout(() => {
          controller.abort();
          done(null);
        }, remaining);
      }
    });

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
      clearTimeout(timer);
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

  async function inspect(
    kind: 'container' | 'volume' | 'network' | 'image',
    id: string,
    deadline?: number,
  ): Promise<Inspection | null> {
    const outcome = await command(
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

  return { command, inspect, watchCreates };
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

function delay(ms: number, waitSignal: AbortSignal): Promise<void> {
  if (ms <= 0 || waitSignal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolvePromise) => {
    let timer: ReturnType<typeof setTimeout>;

    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };

    timer = setTimeout(() => {
      waitSignal.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);

    waitSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Read-only, label-based inspection and bounded readiness waiting, built on
 * top of {@link createDocker}'s `command`/`inspect` rather than duplicating
 * subprocess plumbing.
 */
export function createDockerInspection({
  docker,
  signal,
}: {
  docker: Docker;
  signal: AbortSignal;
}) {
  async function listByLabel(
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

  async function waitForReady({
    containerId,
    expectation,
    timeoutMs = 120000,
    pollIntervalMs = 500,
  }: {
    containerId: string;
    expectation: 'daemon' | 'oneshot';
    timeoutMs?: number;
    pollIntervalMs?: number;
  }): Promise<Readiness> {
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

  return { listByLabel, waitForReady };
}

export type DockerInspection = ReturnType<typeof createDockerInspection>;
