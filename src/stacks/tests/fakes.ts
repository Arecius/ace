import { Rejection, type RejectionError } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { ComposeModel } from '@/docker/lib/composeModel.ts';
import { createDocker, createDockerInspection, type Inspection } from '@/docker/lib/client.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { noVariant } from '@/stacks/lib/variants.ts';
import { outcome as processOutcome } from '../../../tests/helpers/fakeDocker.ts';

export const composeProject = 'ace-shop-feature-abcd1234';

type Answer = { stdout?: string; stderr?: string; exitCode?: number; truncated?: boolean };

const outcome = ({ stdout = '', stderr = '', exitCode = 0, truncated = false }: Answer = {}) => ({
  stdout,
  stderr,
  exitCode,
  truncated,
});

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
  return {
    project: { root: '/work/shop', directory: '/work/shop' },
    manifest: ManifestSchema.parse({
      schemaVersion: 1,
      project: { id: 'shop' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['web'] },
      ...manifest,
    }),
    projectRoot: '/work/shop',
    workspaceName: 'feature',
    workspaceRoot: '/work/shop-workspaces/feature',
    composeProject,
    ports: [],
    variant: noVariant,
    runningVariant: null,
    environment: {},
    ...overrides,
  } as DerivedContext;
}

// Compose with a model already rendered: `prepare` gives it, or rejects with `refusal`; `command`
// records the argv and answers with success unless `answer` says otherwise.
export function fakeCompose({
  model = modelOf({ web: {}, db: {} }),
  refusal = null,
  answer = () => undefined,
}: {
  model?: ComposeModel;
  refusal?: string | RejectionError | null;
  answer?: (argv: string[]) => Answer | undefined;
} = {}) {
  const commands: string[][] = [];

  const compose = {
    prepare: () =>
      refusal ? Promise.reject(new Rejection([refusal])) : Promise.resolve({ model }),
    command: ({ argv }: { argv: string[] }) => {
      commands.push(argv);

      return Promise.resolve(outcome(answer(argv)));
    },
  } as unknown as Compose;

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
