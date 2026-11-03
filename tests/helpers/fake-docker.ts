import { type OperationResult, succeed } from '@/core/operation.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';

// Fake Docker for one single-service project (`web`), shared by the P7 `ace up` tests.

export function outcome(overrides: Partial<ProcessOutcome> = {}): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

export function missingObject(id: string): ProcessOutcome {
  return outcome({ exitCode: 1, stderr: `Error response from daemon: No such object: ${id}` });
}

const digestImage = 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';

const composeValueOptions = new Set([
  '-f',
  '--env-file',
  '--project-directory',
  '--project-name',
  '--profile',
]);

// The Compose verb and its arguments after the global options.
export function composeTail(argv: string[]): string[] {
  let index = 1;

  while (index < argv.length && composeValueOptions.has(argv[index])) {
    index += 2;
  }

  return argv.slice(index);
}

export function composeProjectOf(argv: string[]): string {
  return argv[argv.indexOf('--project-name') + 1];
}

export type FakeContainer = {
  name: string;
  project: string;
  service: string;
  status: string;
  hostPorts: Record<string, string>;
  // Extra container labels, such as the operation label of a task container.
  labels?: Record<string, string>;
  // Docker's health status, when the container has a healthcheck.
  health?: string;
  // Exit code of a container that has exited.
  exitCode?: number;
};

export type FakeStackOptions = {
  // Services the Compose model declares; `web` publishes ACE_PORT_WEB and `store` mounts a volume.
  services?: string[];
  // Port published by a service, by service name; the default is `web` on ACE_PORT_WEB.
  published?: Record<string, { variable: string; target: number }>;
  // Bind mount sources by service, for models that mount host folders.
  binds?: Record<string, string[]>;
  // Compose verb that exits with the given code and stderr; `times` limits how many calls fail,
  // and a list of stderr texts is used in order, the last one repeating.
  failCompose?: { verb: string; exitCode: number; stderr: string | string[]; times?: number };
  // Docker command (`ps`, `network rm`, ...), matched by prefix, that exits with the given code
  // and stderr.
  failDocker?: { verb: string; exitCode: number; stderr: string };
  // Containers that exist before the test starts.
  containers?: FakeContainer[];
  // Outcome of `compose run` (a task); an interrupted one leaves its container behind.
  runOutcome?: Partial<ProcessOutcome>;
  // The container an interrupted `compose run` leaves appears only this long after the run ended,
  // as when Docker finishes creating it after its Compose client was ended.
  lateContainerMs?: number;
  // Called on each `compose run` with its operation label and project, to add containers then.
  onRun?: (
    run: { operation: string; project: string },
    containers: Map<string, FakeContainer>,
  ) => void;
  // `docker rm` exits 1, so a task container cannot be cleaned up.
  failRemove?: boolean;
  // Health status of the containers `compose up` creates, by service.
  health?: Record<string, string>;
  // Services that run once and exit (with the given code) instead of staying up; every other
  // service waits for them with `service_completed_successfully`.
  oneShots?: Record<string, number>;
  // Host port the model publishes for `web` instead of the one it was given.
  publishedPort?: string;
  // Objects that exist with the given labels, by `<kind>:<name>`.
  objects?: Record<string, Record<string, string>>;
};

/**
 * Docker and Compose for the derived stack commands: `compose config` answers with a model that
 * publishes the port variable it was given, `compose up` creates containers labelled with the
 * Compose project it was given, and `ps`/`inspect` read them back. Anything else is refused so an
 * unexpected call fails the test loudly.
 */
export function fakeStack(options: FakeStackOptions = {}) {
  const declared = options.services ?? ['web', 'store'];
  const requests: ProcessRequest[] = [];
  const containers = new Map<string, FakeContainer>();
  const objects: Record<string, Record<string, string>> = { ...options.objects };
  // Containers still to appear, see lateContainerMs.
  const pending: Promise<void>[] = [];
  let composeFailures = 0;

  for (const container of options.containers ?? []) {
    containers.set(container.name, container);
  }

  function serviceModel(name: string, env: Record<string, string>) {
    const service = baseServiceModel(name, env) as { volumes?: unknown[] };

    const binds = (options.binds?.[name] ?? []).map((source) => ({
      type: 'bind',
      source,
      target: '/mnt',
    }));

    return binds.length ? { ...service, volumes: [...(service.volumes ?? []), ...binds] } : service;
  }

  function baseServiceModel(name: string, env: Record<string, string>) {
    const published = options.published ?? { web: { variable: 'ACE_PORT_WEB', target: 80 } };
    const oneShots = Object.keys(options.oneShots ?? {});

    const waits = Object.fromEntries(
      oneShots.map((oneShot) => [oneShot, { condition: 'service_completed_successfully' }]),
    );

    if (oneShots.includes(name)) {
      return { image: digestImage };
    }

    const base = oneShots.length
      ? { image: digestImage, depends_on: waits }
      : { image: digestImage };

    if (!published[name]) {
      return { ...base, volumes: [{ type: 'volume', source: 'records', target: '/data' }] };
    }

    return {
      ...base,
      ports: [
        {
          target: published[name].target,
          published: options.publishedPort ?? env[published[name].variable],
          host_ip: '127.0.0.1',
          protocol: 'tcp',
        },
      ],
    };
  }

  function model(argv: string[], env: Record<string, string>) {
    const project = composeProjectOf(argv);

    return {
      services: Object.fromEntries(declared.map((name) => [name, serviceModel(name, env)])),
      volumes: { records: { name: `${project}_records` } },
      networks: { default: { name: `${project}_default` } },
    };
  }

  function describe(container: FakeContainer) {
    return {
      Id: `cid-${container.name}`,
      Name: `/${container.name}`,
      Config: {
        Labels: {
          'com.docker.compose.project': container.project,
          'com.docker.compose.service': container.service,
          ...container.labels,
        },
      },
      HostConfig: {
        PortBindings: Object.fromEntries(
          Object.entries(container.hostPorts).map(([target, port]) => [
            target,
            [{ HostPort: port }],
          ]),
        ),
      },
      State: {
        Status: container.status,
        ExitCode: container.exitCode ?? 0,
        ...(container.health ? { Health: { Status: container.health } } : {}),
      },
    };
  }

  function compose(argv: string[], env: Record<string, string>): ProcessOutcome {
    const [verb, ...rest] = composeTail(argv);
    const project = composeProjectOf(argv);

    if (options.failCompose?.verb === verb) {
      const { exitCode, stderr, times = Infinity } = options.failCompose;

      if (composeFailures < times) {
        const text = Array.isArray(stderr)
          ? stderr[Math.min(composeFailures, stderr.length - 1)]
          : stderr;

        composeFailures += 1;

        return outcome({ exitCode, stderr: text });
      }
    }

    if (verb === 'run') {
      let index = 0;
      let operation = '';

      while (rest[index]?.startsWith('-')) {
        if (rest[index] === '--label' && rest[index + 1].startsWith('dev.ace.operation=')) {
          operation = rest[index + 1].slice('dev.ace.operation='.length);
        }

        index += rest[index] === '-e' || rest[index] === '--label' ? 2 : 1;
      }

      const result = outcome(options.runOutcome);
      options.onRun?.({ operation, project }, containers);

      // `--rm` removes the container unless the run was interrupted.
      if (result.cancelled || result.timedOut) {
        const name = `${project}-${rest[index]}-run-1`;

        const leave = () =>
          containers.set(name, {
            name,
            project,
            service: rest[index],
            status: 'running',
            hostPorts: {},
            labels: { 'dev.ace.operation': operation },
          });

        if (options.lateContainerMs === undefined) {
          leave();
        } else {
          pending.push(
            new Promise((resolve) => {
              setTimeout(() => {
                leave();
                resolve();
              }, options.lateContainerMs);
            }),
          );
        }
      }

      return result;
    }

    if (verb === 'version') {
      return outcome({ stdout: '2.29.0\n' });
    }

    if (verb === 'config') {
      return outcome({ stdout: JSON.stringify(model(argv, env)) });
    }

    if (verb === 'up') {
      for (const service of rest.filter((entry) => !entry.startsWith('-'))) {
        const exit = options.oneShots?.[service];

        containers.set(`${project}-${service}-1`, {
          name: `${project}-${service}-1`,
          project,
          service,
          status: exit === undefined ? 'running' : 'exited',
          hostPorts: service === 'web' ? { '80/tcp': env.ACE_PORT_WEB } : {},
          health: options.health?.[service],
          exitCode: exit,
        });
      }
    }

    if (verb === 'down') {
      for (const [name, container] of containers) {
        if (container.project === project) {
          containers.delete(name);
        }
      }
    }

    return outcome();
  }

  function respond(request: ProcessRequest): ProcessOutcome {
    const { argv } = request;

    // Anything but Docker is Git or the browser opener; they succeed.
    if (request.executable !== 'docker') {
      return outcome({ stdout: argv[0] === '--version' ? 'git version 2.45.0\n' : '' });
    }

    if (argv[0] === 'version') {
      return outcome({ stdout: '27.1.0\n' });
    }

    if (options.failDocker && argv.join(' ').startsWith(options.failDocker.verb)) {
      return outcome({ exitCode: options.failDocker.exitCode, stderr: options.failDocker.stderr });
    }

    if ((argv[0] === 'volume' || argv[0] === 'network') && argv[1] === 'ls') {
      const [key, value] = argv[argv.indexOf('--filter') + 1].replace('label=', '').split('=');

      return outcome({
        stdout: Object.entries(objects)
          .filter(
            ([id, labels]) =>
              id.startsWith(`${argv[0]}:`) &&
              (value === undefined ? key in labels : labels[key] === value),
          )
          .map(([id]) => `${id.slice(argv[0].length + 1)}\n`)
          .join(''),
      });
    }

    if ((argv[0] === 'volume' || argv[0] === 'network') && argv[1] === 'rm') {
      delete objects[`${argv[0]}:${argv[2]}`];

      return outcome();
    }

    if (argv[0] === 'compose') {
      return compose(argv, request.env);
    }

    if (argv[0] === 'ps') {
      const label = argv[argv.indexOf('--filter') + 1].replace('label=', '');

      const [key, value] = label.split('=');

      return outcome({
        stdout: [...containers.values()]
          .filter((entry) => {
            const labels = {
              'com.docker.compose.project': entry.project,
              ...entry.labels,
            } as Record<string, string>;

            return value === undefined ? key in labels : labels[key] === value;
          })
          .map((container) => `${container.name}\n`)
          .join(''),
      });
    }

    if (argv[0] === 'rm') {
      if (options.failRemove) {
        return outcome({ exitCode: 1, stderr: 'cannot remove' });
      }

      const id = argv[argv.length - 1];

      for (const [name, container] of containers) {
        if (`cid-${container.name}` === id || name === id) {
          containers.delete(name);
        }
      }

      return outcome();
    }

    if (argv[1] === 'inspect') {
      const kind = argv[0];
      const id = argv[argv.length - 1];

      const container = [...containers.values()].find(
        (entry) => entry.name === id || `cid-${entry.name}` === id,
      );

      if (kind === 'container' && container) {
        return outcome({ stdout: JSON.stringify([describe(container)]) });
      }

      const labels = objects[`${kind}:${id}`];

      if (labels) {
        return outcome({
          stdout: JSON.stringify([
            kind === 'container'
              ? { Id: `cid-${id}`, Name: `/${id}`, Config: { Labels: labels } }
              : { Name: id, Labels: labels },
          ]),
        });
      }

      return missingObject(id);
    }

    return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
  }

  const runner: ProcessRunner = {
    run(request: ProcessRequest): Promise<OperationResult<ProcessOutcome>> {
      requests.push(request);

      return Promise.resolve(succeed(respond(request)));
    },
  };

  // Resolves once every late container has appeared.
  const settled = () => Promise.all(pending).then(() => {});

  return { runner, requests, containers, objects, settled };
}
