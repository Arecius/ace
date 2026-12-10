import { assertEquals } from '@std/assert';
import type { Docker } from '@/docker/docker.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';
import { seedableVolumes } from '@/projects/lib/initDraft.ts';
import { seedVolumeSizes } from '@/projects/queries/seedVolumeSizes.ts';

const volumes = [
  { name: 'pgdata', scope: 'workspace' as const, seeded: false, composeVolume: 'shop_pgdata' },
  { name: 'shared', scope: 'external' as const, seeded: false, composeVolume: 'shared' },
  { name: 'cache', scope: 'workspace' as const, seeded: false, composeVolume: 'shop_cache' },
  { name: 'scratch', scope: 'workspace' as const, seeded: false, composeVolume: null },
];

function dockerAnswering(stdout: string, exitCode = 0) {
  const asked: string[][] = [];

  const docker: Pick<Docker, 'command'> = {
    command: (argv: string[]) => {
      asked.push(argv);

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

  return { docker, asked };
}

Deno.test('only the volumes of the workspace can be seeded, never an external one', () => {
  assertEquals(
    seedableVolumes(volumes).map(({ name }) => name),
    ['pgdata', 'cache', 'scratch'],
  );
});

Deno.test(
  'each seedable volume gets the size Docker gives its Compose volume, or none',
  async () => {
    const { docker, asked } = dockerAnswering('shop_pgdata\t1.2GB\nshop_cache\tN/A\nother\t3MB\n');

    assertEquals(await seedVolumeSizes(docker, seedableVolumes(volumes)), [
      { name: 'pgdata', size: '1.2GB' },
      { name: 'cache', size: null },
      { name: 'scratch', size: null },
    ]);

    assertEquals(asked.length, 1);
    assertEquals(asked[0].slice(0, 3), ['system', 'df', '--verbose']);
  },
);

Deno.test('a volume size Docker refuses to give is no size', async () => {
  const { docker } = dockerAnswering('shop_pgdata\t1.2GB\n', 1);

  assertEquals(await seedVolumeSizes(docker, seedableVolumes(volumes).slice(0, 1)), [
    { name: 'pgdata', size: null },
  ]);
});
