import type { Trace } from '@/core/trace.ts';
import { createDocker, createDockerInspection } from '@/docker/lib/client.ts';
import {
  firstEntryScript,
  listingScript,
  reflinkProbeScript,
  sizeScript,
} from '@/volumes/lib/scripts.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';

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
  const existing = new Set([...volumes, ...Object.keys(labelled)]);
  const calls: string[][] = [];
  const events: string[] = [];

  const { signal } = new AbortController();
  const docker = createDocker({ signal, runner: { run: ({ argv }) => respond(argv) } });
  const inspection = createDockerInspection({ docker, signal });

  function respond(argv: string[]) {
    if (argv[0] === 'volume' && argv[1] === 'inspect' && argv[3] !== '{{.Mountpoint}}') {
      const name = argv[4];

      const output = existing.has(name)
        ? outcome({ stdout: JSON.stringify([{ Name: name, Labels: labelled[name] ?? {} }]) })
        : outcome({ exitCode: 1, stderr: 'No such volume' });

      return Promise.resolve(output);
    }

    if (argv[0] === 'volume' && argv[1] === 'ls' && argv[2] === '--quiet') {
      const [key, value] = argv[4].slice('label='.length).split('=');

      const names = Object.entries(labelled)
        .filter(([name, labels]) => existing.has(name) && labels[key] === value)
        .map(([name]) => name);

      return Promise.resolve(outcome({ stdout: names.join('\n') }));
    }

    // The copy and seed assertions track the commands outside the metadata reads.
    calls.push(argv);

    if (argv[0] === 'volume' && argv[1] === 'create') {
      existing.add(argv.at(-1) as string);
    }

    if (argv[0] === 'volume' && argv[1] === 'rm') {
      existing.delete(argv.at(-1) as string);
    }

    const stdout = argv[0] === 'run' ? (scriptOutput[argv.at(-1) as string] ?? '') : '';

    return Promise.resolve(outcome({ stdout, ...answer(argv) }));
  }

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: ({ event, operation }) => {
      events.push(`${operation} ${event}`);
    },
  };

  // What an operation receives of Docker, apart from its own input.
  const tools = { docker, inspection };

  return { docker, inspection, tools, trace, calls, events, existing };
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
