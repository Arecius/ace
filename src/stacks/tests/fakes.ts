import type { Trace } from '@/core/trace.ts';
import {
  type ComposeModel,
  createCompose,
  createDocker,
  createDockerInspection,
  type Inspection,
} from '@/docker/docker.ts';
import { ManifestSchema } from '@/projects/projects.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { noVariant } from '@/stacks/lib/variants.ts';
import { assertEquals } from '@std/assert';
import { join, resolve } from '@std/path';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';
import {
  composeProjectOf,
  composeTail,
  outcome as processOutcome,
} from '../../../tests/helpers/fakeDocker.ts';

import { testRoot } from '../../../tests/helpers/testRoot.ts';

export const composeProject = 'ace-shop-feature-abcd1234';

type Answer = { stdout?: string; stderr?: string; exitCode?: number; truncated?: boolean };

// A trace that keeps each log line as `<operation> <event>`.
export function tracing() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: ({ operation, event }) => {
      events.push(`${operation} ${event}`);
    },
  };

  return { trace, events };
}

export function modelOf(services: Record<string, unknown>, volumes: Record<string, unknown> = {}) {
  return { services, volumes, networks: {} } as unknown as ComposeModel;
}

// The derived context of the workspace `feature` of the project `shop`.
export function contextOf(
  manifest: Record<string, unknown> = {},
  overrides: Partial<DerivedContext> = {},
): DerivedContext {
  const project = overrides.project ?? { root: '/work/shop', directory: '/work/shop' };

  const parsed =
    overrides.manifest ??
    ManifestSchema.parse({
      schemaVersion: 1,
      project: { id: 'shop' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['web'] },
      ...manifest,
    });

  return {
    project,
    manifest: parsed,
    projectRoot: '/work/shop',
    repositoryRoots: Object.values(parsed.repositories).map(({ path }) =>
      resolve(project.root, path),
    ),
    workspaceName: 'feature',
    workspaceRoot: join(testRoot, 'stack-contexts', crypto.randomUUID()),
    composeProject,
    ports: [],
    variant: noVariant,
    runningVariant: null,
    environment: {},
    ...overrides,
  } as DerivedContext;
}

// Records the requested Compose actions after the global options. Model requests have their own
// reply so callers can still assert the action sequence when an operation renders first.
export function fakeCompose({
  model = modelOf({ web: {}, db: {} }),
  refusal = null,
  modelExitCode = 1,
  answer = () => undefined,
}: {
  model?: ComposeModel | ((project: string) => ComposeModel);
  refusal?: string | null;
  modelExitCode?: number;
  answer?: (argv: string[]) => Partial<ProcessOutcome> | undefined;
} = {}) {
  const commands: string[][] = [];

  const compose = createCompose({
    signal: new AbortController().signal,
    runner: {
      run({ argv }) {
        assertEquals(argv[0], 'compose');
        const action = composeTail(argv);

        if (action.join(' ') === 'config --format json') {
          if (refusal === 'compose_must_not_run') {
            throw new Error('Compose was asked to render the model');
          }

          if (refusal === 'compose_failed') {
            return Promise.resolve(processOutcome({ exitCode: modelExitCode }));
          }

          const rendered = typeof model === 'function' ? model(composeProjectOf(argv)) : model;

          const stdout =
            refusal === 'compose_output_invalid' ? 'not JSON' : JSON.stringify(rendered);

          return Promise.resolve(processOutcome({ stdout }));
        }

        commands.push(action);

        return Promise.resolve(processOutcome(answer(action)));
      },
    },
  });

  return { compose, commands };
}

export function container(
  service: string,
  state: Inspection['State'] = { Status: 'running', ExitCode: 0 },
): Inspection {
  return {
    Id: `id-${service}`,
    Config: { Labels: { 'com.docker.compose.service': service } },
    State: state,
  } as Inspection;
}

// The stack listing shows the supplied containers. A subsequent readiness inspection is healthy.
export function fakeInspection(containers: Inspection[] = []) {
  const { signal } = new AbortController();

  const docker = createDocker({
    signal,
    runner: {
      run({ argv }) {
        if (argv[0] === 'ps') {
          return Promise.resolve(
            processOutcome({
              stdout: containers.map((_entry, index) => `listed-${index}`).join('\n'),
            }),
          );
        }

        const reference = argv.at(-1) ?? '';
        const listed = Number(/^listed-(\d+)$/.exec(reference)?.[1]);

        const inspected = containers[listed] ?? {
          State: { Status: 'running', ExitCode: 0, Health: { Status: 'healthy' } },
        };

        return Promise.resolve(processOutcome({ stdout: JSON.stringify([inspected]) }));
      },
    },
  });

  return createDockerInspection({ docker, signal });
}

// A Docker that answers every command with success and knows no object, unless told otherwise.
export function fakeDocker({
  answer = () => undefined,
  inspect = () => null,
}: {
  answer?: (argv: string[]) => Answer | undefined;
  inspect?: (kind: string, name: string) => Inspection | null;
} = {}) {
  const calls: string[][] = [];

  const { signal } = new AbortController();

  const client = createDocker({
    signal,
    runner: {
      run({ argv }) {
        const found = inspect(argv[0], argv.at(-1)!);

        return Promise.resolve(
          processOutcome(
            found ? { stdout: JSON.stringify([found]) } : { exitCode: 1, stderr: 'No such object' },
          ),
        );
      },
    },
  });

  const docker = {
    ...client,
    command(argv: string[]) {
      calls.push(argv);

      return Promise.resolve(processOutcome(answer(argv)));
    },
  };

  return { docker, calls };
}
