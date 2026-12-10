import { assertEquals } from '@std/assert';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';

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

// The image the model gives every service.
export const serviceImage =
  'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236';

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
  id?: string;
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
  // When Docker made an object, by `kind:name` as in `objects`: a volume's `CreatedAt`, a network's
  // `Created`.
  created?: Record<string, string>;
  // Volumes the model declares, all mounted by `store`; the default is `records`.
  volumes?: string[];
  // Services whose container has a terminal (`tty` and `stdin_open`).
  terminals?: string[];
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
  // An interrupted `compose run` leaves no container, as when Compose removed it itself.
  runLeavesNothing?: boolean;
  // The container an interrupted `compose run` leaves is being removed by Docker for this long
  // (state `removing`): `docker rm` answers that its removal is already in progress.
  removingMs?: number;
  // Called on each `compose run` with its operation label, project and container name (`--name`),
  // to add containers then.
  onRun?: (
    run: { operation: string; project: string; name: string },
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
  // What `compose config --hash` says of a service now; a container `compose up` makes keeps it in
  // its label. Without it the fake knows no hashes.
  configHash?: (service: string) => string;
  // Services the Compose model gives a build from a remote context, which no copy can share: its
  // build result is `unshared`, and `compose build` runs. Their image is named for the project, and exists.
  remoteBuilds?: string[];
  // Images the engine has; the services' own by default. One that says `no-command` has no
  // command of its own.
  images?: string[];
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
  const eventReaders = new Set<(container: FakeContainer, action?: string) => void>();
  const setContainer = containers.set.bind(containers);
  containers.set = (name, container) => {
    setContainer(name, container);

    for (const read of eventReaders) {
      read(container);
    }

    return containers;
  };

  const deleteContainer = containers.delete.bind(containers);
  containers.delete = (name) => {
    const container = containers.get(name);
    const removed = deleteContainer(name);

    if (container) {
      for (const read of eventReaders) {
        read(container, 'destroy');
      }
    }

    return removed;
  };

  const objects: Record<string, Record<string, string>> = { ...options.objects };
  // Containers still to appear, see lateContainerMs.
  const pending: Promise<void>[] = [];
  // Names of containers Docker is still creating: taken, though no container has them yet.
  const reserved = new Set<string>();
  // Images the engine has; `images: []` is an engine with none.
  const images = options.images ?? [serviceImage];
  let composeFailures = 0;
  let createdContainers = 0;

  for (const container of options.containers ?? []) {
    containers.set(container.name, container);
  }

  function serviceModel(name: string, env: Record<string, string>, project: string) {
    const service = {
      ...(baseServiceModel(name, env) as { volumes?: unknown[] }),
      ...(options.terminals?.includes(name) ? { tty: true, stdin_open: true } : {}),
      ...(options.remoteBuilds?.includes(name)
        ? { image: `${project}-${name}`, build: { context: 'https://example.test/build.git' } }
        : {}),
    };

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
      return { image: serviceImage };
    }

    const base = oneShots.length
      ? { image: serviceImage, depends_on: waits }
      : { image: serviceImage };

    if (!published[name]) {
      return {
        ...base,
        volumes: (options.volumes ?? ['records']).map((source) => ({
          type: 'volume',
          source,
          target: source === 'records' ? '/data' : `/${source}`,
        })),
      };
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
      services: Object.fromEntries(
        declared.map((name) => [name, serviceModel(name, env, project)]),
      ),
      volumes: Object.fromEntries(
        (options.volumes ?? ['records']).map((key) => [key, { name: `${project}_${key}` }]),
      ),
      networks: { default: { name: `${project}_default` } },
    };
  }

  function describe(container: FakeContainer) {
    return {
      Id: container.id ?? `cid-${container.name}`,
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

  // Docker finishes creating this container only after `ms`; until then its name is taken.
  function appearLater(container: FakeContainer, ms: number) {
    reserved.add(container.name);

    pending.push(
      new Promise((resolve) => {
        setTimeout(() => {
          reserved.delete(container.name);
          containers.set(container.name, container);
          resolve();
        }, ms);
      }),
    );
  }

  // `docker create --name <name> [--label key=value]... [options] <image> [command]`: one that never
  // starts. A name already taken, by a container or one still being created, is a conflict.
  function create(argv: string[]): ProcessOutcome {
    const labels: Record<string, string> = {};
    let name = '';
    let index = 1;

    while (argv[index]?.startsWith('-')) {
      const [option, value] = [argv[index], argv[index + 1]];

      if (option === '--name') {
        name = value;
      }

      if (option === '--label') {
        const separator = value.indexOf('=');
        labels[value.slice(0, separator)] = value.slice(separator + 1);
      }

      index += 2;
    }

    const built = (options.remoteBuilds ?? []).some((service) =>
      argv[index].endsWith(`-${service}`),
    );

    if (!images.includes(argv[index]) && !built) {
      return outcome({
        exitCode: 1,
        stderr: `Error response from daemon: No such image: ${argv[index]}`,
      });
    }

    // An image with no command of its own, such as one built `FROM scratch` for data only.
    if (argv[index].includes('no-command') && argv.length === index + 1) {
      return outcome({ exitCode: 1, stderr: 'Error response from daemon: no command specified' });
    }

    if (containers.has(name) || reserved.has(name)) {
      return outcome({
        exitCode: 1,
        stderr: `Error response from daemon: Conflict. The container name "/${name}" is already in use`,
      });
    }

    const { 'com.docker.compose.project': project = '', ...rest } = labels;

    createdContainers += 1;
    const id = `standin-${createdContainers}`;

    containers.set(name, {
      name,
      id,
      project,
      service: '',
      status: 'created',
      hostPorts: {},
      labels: rest,
    });

    return outcome({ stdout: `${id}\n` });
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
      let given = '';

      while (rest[index]?.startsWith('-')) {
        if (rest[index] === '--label' && rest[index + 1].startsWith('dev.ace.operation=')) {
          operation = rest[index + 1].slice('dev.ace.operation='.length);
        }

        if (rest[index] === '--name') {
          given = rest[index + 1];
        }

        index += ['-e', '--label', '--name'].includes(rest[index]) ? 2 : 1;
      }

      const name = given || `${project}-${rest[index]}-run-1`;
      const result = outcome(options.runOutcome);
      options.onRun?.({ operation, project, name }, containers);

      // `--rm` removes the container unless the run was interrupted.
      if ((result.cancelled || result.timedOut) && !options.runLeavesNothing) {
        const container = {
          name,
          project,
          service: rest[index],
          status: 'running',
          hostPorts: {},
          labels: { 'dev.ace.operation': operation },
        };

        if (options.removingMs !== undefined) {
          containers.set(name, { ...container, status: 'removing' });
          pending.push(
            new Promise((resolve) => {
              setTimeout(() => {
                containers.delete(name);
                resolve();
              }, options.removingMs);
            }),
          );
        } else if (options.lateContainerMs === undefined) {
          containers.set(name, container);
        } else {
          appearLater(container, options.lateContainerMs);
        }
      }

      return result;
    }

    if (verb === 'version') {
      return outcome({ stdout: '2.29.0\n' });
    }

    if (verb === 'config' && rest.includes('--hash') && options.configHash) {
      const asked = rest[rest.indexOf('--hash') + 1].split(',');

      return outcome({
        stdout: asked.map((name) => `${name} ${options.configHash?.(name)}\n`).join(''),
      });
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
          ...(options.configHash
            ? { labels: { 'com.docker.compose.config-hash': options.configHash(service) } }
            : {}),
        });
      }
    }

    if (verb === 'down') {
      for (const [name, container] of containers) {
        if (container.project === project) {
          containers.delete(name);
        }
      }

      if (rest.includes('--volumes')) {
        for (const [id, labels] of Object.entries(objects)) {
          if (id.startsWith('volume:') && labels['com.docker.compose.project'] === project) {
            delete objects[id];
          }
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

    if (argv[0] === 'image' && argv[1] === 'ls') {
      const [key, value] = argv[argv.indexOf('--filter') + 1].replace('label=', '').split('=');

      return outcome({
        stdout: Object.entries(objects)
          .filter(
            ([id, labels]) =>
              id.startsWith('image:') &&
              (value === undefined ? key in labels : labels[key] === value),
          )
          .map(([id]) => `${id.slice('image:'.length)}\n`)
          .join(''),
      });
    }

    if (argv[0] === 'image' && argv[1] === 'rm') {
      delete objects[`image:${argv[2]}`];

      return outcome();
    }

    if ((argv[0] === 'volume' || argv[0] === 'network') && argv[1] === 'ls') {
      const [key, value] = argv[argv.indexOf('--filter') + 1].replace('label=', '').split('=');

      // The listing of seed volumes asks for their labels too.
      if (key === 'dev.ace.seed-role') {
        return outcome({
          stdout: Object.entries(objects)
            .filter(([id, labels]) => id.startsWith('volume:') && key in labels)
            .map(([id, labels]) =>
              [
                id.slice('volume:'.length),
                labels[key],
                labels['dev.ace.seed-base'] ?? '',
                labels['dev.ace.seed-stack'] ?? '',
                labels['com.docker.compose.project'] ?? '',
                labels['dev.ace.seed-checkout'] ?? '',
              ].join('\t'),
            )
            .join('\n'),
        });
      }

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

    if (argv[0] === 'create') {
      return create(argv);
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
        if ((container.id ?? `cid-${container.name}`) === id || name === id) {
          if (container.status === 'removing') {
            return outcome({
              exitCode: 1,
              stderr: `Error response from daemon: removal of container ${id} is already in progress`,
            });
          }

          containers.delete(name);
        }
      }

      return outcome();
    }

    if (argv[1] === 'inspect') {
      const kind = argv[0];
      const id = argv[argv.length - 1];

      const container = [...containers.values()].find(
        (entry) => entry.name === id || (entry.id ?? `cid-${entry.name}`) === id,
      );

      if (kind === 'container' && container) {
        return outcome({ stdout: JSON.stringify([describe(container)]) });
      }

      const labels = objects[`${kind}:${id}`];

      const shapes: Record<string, () => unknown> = {
        container: () => ({ Id: `cid-${id}`, Name: `/${id}`, Config: { Labels: labels } }),
        image: () => ({ Id: id, RepoTags: [id], Config: { Labels: labels } }),
      };

      if (labels) {
        return outcome({
          stdout: JSON.stringify([
            shapes[kind]?.() ?? {
              Name: id,
              Labels: labels,
              ...(options.created?.[`${kind}:${id}`]
                ? {
                    [kind === 'volume' ? 'CreatedAt' : 'Created']: options.created[`${kind}:${id}`],
                  }
                : {}),
            },
          ]),
        });
      }

      return missingObject(id);
    }

    return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
  }

  const runner: ProcessRunner = {
    run(request: ProcessRequest): Promise<ProcessOutcome> {
      if (request.executable.split('/').at(-1) === 'docker') {
        assertEquals(request.parentBound, true, 'Docker request escaped supervision');
        assertEquals(request.group, true, 'Docker request escaped its process group');
      }

      requests.push(request);

      if (request.argv[0] === 'system' && request.argv[1] === 'dial-stdio') {
        if (options.failDocker?.verb === 'events') {
          return Promise.resolve(outcome(options.failDocker));
        }

        return new Promise((resolve) => {
          const read = (container: FakeContainer, action = 'create') => {
            const extended = request as ProcessRequest & {
              onOutput?: (bytes: Uint8Array, source: 'stdout' | 'stderr') => void;
            };

            extended.onOutput?.(
              new TextEncoder().encode(
                `${JSON.stringify({
                  Action: action,
                  Actor: {
                    ID: container.id ?? `cid-${container.name}`,
                    Attributes: {
                      name: container.name,
                      'com.docker.compose.project': container.project,
                      ...container.labels,
                    },
                  },
                })}\n`,
              ),
              'stdout',
            );
          };

          eventReaders.add(read);
          request.onOutput?.(
            new TextEncoder().encode('HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n'),
            'stdout',
          );

          const stop = () => {
            eventReaders.delete(read);
            resolve(outcome({ cancelled: true }));
          };

          request.signal.addEventListener('abort', stop, { once: true });

          if (request.signal.aborted) {
            stop();
          }
        });
      }

      return Promise.resolve(respond(request));
    },
  };

  // Resolves once every late container has appeared.
  const settled = () => Promise.all(pending).then(() => {});

  return { runner, requests, containers, objects, settled, appearLater };
}
