import { join } from '@std/path';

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

function composeProjectOf(argv: string[]): string {
  return argv[argv.indexOf('--project-name') + 1];
}

/**
 * Fake Docker for one single-service project: host inspection, Compose config, Compose up and the
 * post-up ownership inspections. Containers and networks exist only after `compose up`; anything
 * the real flow does not use is refused so an unexpected call fails the test loudly.
 */
export type FakeDockerOptions = {
  // Compose subcommand that exits 1 with a daemon error (`config` or `up`).
  failCompose?: 'config' | 'up';
  // Value of the `dev.ace.project` label on every owned object.
  projectId?: string;
  // Services the Compose model declares.
  services?: string[];
};

export function fakeDockerRunner(
  stateDir: string,
  requests: ProcessRequest[] = [],
  options: FakeDockerOptions = {},
): ProcessRunner {
  const declared = options.services ?? ['web'];
  const started = new Set<string>();
  let startedProject = '';

  // Owner of an inspected object: the workspace whose Compose project prefixes its name; a
  // container id belongs to the project last brought up.
  async function ownership(name: string): Promise<Record<string, string>> {
    const registry = JSON.parse(await Deno.readTextFile(join(stateDir, 'registry.json')));
    const [installation] = Object.values(registry.installations) as { id: string }[];

    const workspaces = Object.values(registry.workspaces) as {
      id: string;
      composeProject: string;
    }[];

    const workspace =
      workspaces.find((entry) =>
        (name.startsWith('cid-') ? startedProject : name).startsWith(entry.composeProject),
      ) ?? workspaces[0];

    return {
      'dev.ace.managed': 'true',
      'dev.ace.installation': installation.id,
      'dev.ace.workspace': workspace.id,
      'dev.ace.project': options.projectId ?? 'fake-adapter-test',
    };
  }

  async function respond(argv: string[]): Promise<ProcessOutcome> {
    if (argv[0] === 'context' && argv[1] === 'inspect') {
      return outcome({
        stdout: JSON.stringify([
          {
            Endpoints: { docker: { Host: 'unix:///var/run/docker.sock' } },
          },
        ]),
      });
    }

    if (argv[0] === 'info') {
      return outcome({ stdout: 'fake-daemon-id\n' });
    }

    if (argv[0] === 'ps') {
      // The workspace's containers (label filter) exist after up; host inspection sees none.
      return outcome({
        stdout:
          started.size && argv.includes('--filter')
            ? [...started].map((service) => `cid-${service}\n`).join('')
            : '',
      });
    }

    if (argv[0] === 'compose') {
      if (options.failCompose && argv.includes(options.failCompose)) {
        return outcome({ exitCode: 1, stderr: 'Error response from daemon: injected failure' });
      }

      if (argv.includes('config')) {
        return outcome({
          stdout: JSON.stringify({
            services: Object.fromEntries(declared.map((name) => [name, { image: digestImage }])),
            networks: { default: { name: `${composeProjectOf(argv)}_default` } },
          }),
        });
      }

      if (argv.includes('up')) {
        startedProject = composeProjectOf(argv);

        for (const service of argv.slice(argv.indexOf('up') + 1)) {
          if (!service.startsWith('-')) {
            started.add(service);
          }
        }
      }

      return outcome();
    }

    if (argv[1] === 'inspect' && ['container', 'network'].includes(argv[0])) {
      if (!started.size) {
        return missingObject(argv[2]);
      }

      const labels = await ownership(argv[2]);
      const service = argv[2].startsWith('cid-') ? argv[2].slice(4) : [...started][0];

      return outcome({
        stdout: JSON.stringify([
          argv[0] === 'container'
            ? {
                Id: `cid-${service}`,
                Name: `/${argv[2]}`,
                Config: { Labels: { ...labels, 'com.docker.compose.service': service } },
                State: { Status: 'running', ExitCode: 0 },
              }
            : { Name: argv[2], Labels: labels },
        ]),
      });
    }

    return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
  }

  return {
    async run(request: ProcessRequest): Promise<OperationResult<ProcessOutcome>> {
      requests.push(request);

      return succeed(await respond(request.argv));
    },
  };
}
