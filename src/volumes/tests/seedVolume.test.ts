import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { ComposeSchema } from '@/infrastructure/composeModel.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { SeedVolume } from '@/volumes/operations/seedVolume.ts';
import { fakeDocker } from './fakeDocker.ts';

const model = ComposeSchema.parse({
  services: {
    db: { image: 'postgres', volumes: [{ type: 'volume', source: 'data', target: '/data' }] },
  },
  volumes: { data: {} },
  networks: {},
});

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml'] },
  defaults: { services: ['db'] },
  resources: { volumes: { data: { seed: 'default' } } },
});

const input = {
  composeProject: 'feature',
  workspaceName: 'feature',
  manifest,
  model,
  sources: { default: 'default' },
  confirmCopy: false,
  key: 'data',
  from: 'default',
  notice: () => {},
};

Deno.test('Volumes.SeedVolume copies one source', async () => {
  const fake = fakeDocker({ volumes: ['default_data'] });
  assertEquals(
    await SeedVolume.execute({
      ...input,
      docker: fake.tools.docker,
      restartDocker: fake.tools.docker,
    }),
    {
      key: 'data',
      target: 'feature_data',
      from: 'default',
      source: 'default_data',
      strategy: 'reflink',
      paused: [],
    },
  );
});

Deno.test(
  'Volumes.SeedVolume rejects an unavailable image, a running task, or a Docker refusal',
  async () => {
    for (const [verb, result, id] of [
      ['image', { exitCode: 1 }, 'volume_copy_image_missing'],
      ['ps', { stdout: 'task\trunning\tTrue\n' }, 'volume_in_use'],
      ['ps', { exitCode: 1 }, 'docker_inspect_failed'],
    ] as const) {
      const fake = fakeDocker({
        volumes: ['default_data'],
        answer: (argv) => (argv[0] === verb ? result : undefined),
      });

      const rejection = await assertRejects(
        () =>
          SeedVolume.execute({
            ...input,
            docker: fake.tools.docker,
            restartDocker: fake.tools.docker,
          }),
        Rejection,
      );

      assertEquals(rejection.errors, [{ id }]);
    }
  },
);
