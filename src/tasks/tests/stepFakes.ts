import type { Docker, Inspection } from '@/docker/docker.ts';
import { fakeDocker } from '@/stacks/tests/fakes.ts';

type Answer = { stdout?: string; stderr?: string; exitCode?: number };

// A Docker whose create-event watch starts (or not, with `subscribed: false`) and sees no create,
// and whose name holders hold: each `create` answers an id that names its labels, which `inspect`
// gives back.
export function stepDocker({
  subscribed = true,
  answer = () => undefined,
}: { subscribed?: boolean; answer?: (argv: string[]) => Answer | undefined } = {}) {
  const { docker, calls } = fakeDocker({
    answer: (argv) => {
      const given = answer(argv);

      if (given || argv[0] !== 'create') {
        return given;
      }

      const labels = argv.filter((_, index) => argv[index - 1] === '--label');

      return { stdout: `holder:${labels.join(',')}\n` };
    },
    inspect: (_kind, id) => (id.startsWith('holder:') ? holder(id) : null),
  });

  const watches: string[][] = [];

  const watching = Object.assign(docker, {
    watchCreates: (name: string, labels: Record<string, string>) => {
      watches.push([labels['com.docker.compose.project'], labels['dev.ace.operation'], name]);

      return {
        created: new Promise<void>(() => {}),
        gone: new Promise<void>(() => {}),
        ready: Promise.resolve(subscribed),
        destroyed: false,
        id: undefined,
        healthy: true,
        stop: () => Promise.resolve(true),
      };
    },
  }) as Docker;

  return { docker: watching, calls, watches };
}

function holder(id: string): Inspection {
  const labels = Object.fromEntries(
    id
      .slice('holder:'.length)
      .split(',')
      .map((label) => label.split('=')),
  );

  return { Id: id, Config: { Labels: labels } } as unknown as Inspection;
}
