import { assertEquals } from '@std/assert';
import { createDocker } from '@/docker/docker.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';
import { ListSeedableVolumes } from '@/projects/operations/listSeedableVolumes.ts';
import { FetchSeedVolumeSizes } from '@/projects/operations/fetchSeedVolumeSizes.ts';

const volumes = [
  { name: 'pgdata', scope: 'workspace' as const, seeded: false, composeVolume: 'shop_pgdata' },
  { name: 'shared', scope: 'external' as const, seeded: false, composeVolume: 'shared' },
  { name: 'cache', scope: 'workspace' as const, seeded: false, composeVolume: 'shop_cache' },
  { name: 'scratch', scope: 'workspace' as const, seeded: false, composeVolume: null },
];

function dockerAnswering(stdout: string, exitCode = 0) {
  const asked: string[][] = [];

  const runner: ProcessRunner = {
    run: ({ executable, argv }) => {
      asked.push([executable, ...argv]);

      const outcome: ProcessOutcome = {
        exitCode,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout,
        stderr: '',
        truncated: false,
      };

      return Promise.resolve(outcome);
    },
  };

  return { docker: createDocker({ runner, signal: new AbortController().signal }), asked };
}

Deno.test('Projects.ListSeedableVolumes returns the workspace-scoped volumes', async () => {
  assertEquals(
    (await ListSeedableVolumes.execute({ volumes })).map(({ name }) => name),
    ['pgdata', 'cache', 'scratch'],
  );
});

Deno.test(
  'each seedable volume gets the size Docker gives its Compose volume, or none',
  async () => {
    const { docker, asked } = dockerAnswering('shop_pgdata\t1.2GB\nshop_cache\tN/A\nother\t3MB\n');

    const seedable = await ListSeedableVolumes.execute({ volumes });

    assertEquals(await FetchSeedVolumeSizes.execute({ docker, volumes: seedable }), [
      { name: 'pgdata', size: '1.2GB' },
      { name: 'cache', size: null },
      { name: 'scratch', size: null },
    ]);

    assertEquals(asked, [
      [
        'docker',
        'system',
        'df',
        '--verbose',
        '--format',
        '{{range .Volumes}}{{.Name}}{{"\\t"}}{{.Size}}{{println}}{{end}}',
      ],
    ]);
  },
);

Deno.test('a volume size Docker refuses to give is no size', async () => {
  const { docker } = dockerAnswering('shop_pgdata\t1.2GB\n', 1);

  assertEquals(await FetchSeedVolumeSizes.execute({ docker, volumes: [volumes[0]] }), [
    { name: 'pgdata', size: null },
  ]);
});
