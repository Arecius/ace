import { succeed } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import {
  firstEntryScript,
  listingScript,
  reflinkProbeScript,
  sizeScript,
} from '@/volumes/helper.ts';

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

const scriptOutput: Record<string, string> = {
  [listingScript]: 'hash-1\n',
  [sizeScript]: '100\n1000\n',
  [firstEntryScript]: '',
  [reflinkProbeScript]: 'reflink\n',
};

// A Docker that knows which volumes exist and answers every command with success; `answer` says
// otherwise for the commands a test cares about. A helper container prints what its script would
// for a volume that copies well.
export function fakeDocker({
  volumes = [],
  labelled = {},
  answer = () => undefined,
}: {
  volumes?: string[];
  // Volume name -> its labels, for the listing by label.
  labelled?: Record<string, Record<string, string>>;
  answer?: (argv: string[]) => Answer | undefined;
} = {}) {
  const existing = new Set(volumes);
  const calls: string[][] = [];
  const events: string[] = [];

  const docker = {
    command(argv: string[]) {
      calls.push(argv);

      if (argv[0] === 'volume' && argv[1] === 'create') {
        existing.add(argv.at(-1) as string);
      }

      if (argv[0] === 'volume' && argv[1] === 'rm') {
        existing.delete(argv.at(-1) as string);
      }

      const stdout = argv[0] === 'run' ? (scriptOutput[argv.at(-1) as string] ?? '') : '';

      return Promise.resolve(
        succeed({
          stdout,
          stderr: '',
          exitCode: 0,
          signal: null,
          timedOut: false,
          truncated: false,
          ...answer(argv),
        }),
      );
    },
    inspect(_kind: string, id: string) {
      return Promise.resolve(succeed(existing.has(id) ? ({ Name: id } as Inspection) : null));
    },
  } as unknown as Docker;

  const inspection = {
    listByLabel(_kind: string, label: string) {
      const [key, value] = label.split('=');

      return Promise.resolve(
        succeed(
          Object.entries(labelled)
            .filter(([, labels]) => labels[key] === value)
            .map(([name, labels]) => ({ Name: name, Labels: labels }) as Inspection),
        ),
      );
    },
  } as unknown as DockerInspection;

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: ({ event, operation }) => {
      events.push(`${operation} ${event}`);
    },
  };

  return { docker, inspection, trace, calls, events, existing };
}

// The docker commands in order: the script of a helper container, else the first two words.
export function verbs(calls: string[][]): string[] {
  return calls.map((argv) =>
    argv[0] === 'run' ? `run ${argv.at(-1)}` : argv.slice(0, 2).join(' '),
  );
}

// Whether the command runs the script in a helper container that mounts the volume.
export function runs(argv: string[], script: string, volume?: string): boolean {
  return (
    argv[0] === 'run' &&
    argv.at(-1) === script &&
    (!volume || argv.some((word) => word.startsWith(`${volume}:`)))
  );
}
