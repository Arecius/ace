import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { FetchImageContent } from '@/docker/operations/fetchImageContent.ts';
import { FetchImageRemovalCommand } from '@/docker/operations/fetchImageRemovalCommand.ts';
import { FetchImageSizes } from '@/docker/operations/fetchImageSizes.ts';
import { FetchImageTagTimes } from '@/docker/operations/fetchImageTagTimes.ts';
import { ListImageIds } from '@/docker/operations/listImageIds.ts';
import { ListImageTags } from '@/docker/operations/listImageTags.ts';
import { PruneBuildCache } from '@/docker/operations/pruneBuildCache.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { TagImage } from '@/docker/operations/tagImage.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { dockerAnswering } from './dockerAnswering.ts';

Deno.test('Docker lists image references, IDs and tags with the selected projection', async () => {
  const all = outcome({ stdout: 'sha256:11\n sha256:22\n' });
  const repository = outcome({ stdout: 'sha256:11\tlatest\nsha256:11\told\n' });
  const reference = outcome({ stdout: 'abc\n' });
  const tags = outcome({ stdout: ' latest\n\n older\n' });

  const { docker, requests } = dockerAnswering(({ argv }) => {
    if (argv.includes('--all')) {
      return all;
    }

    if (argv.includes('--quiet')) {
      return reference;
    }

    return argv.includes('--no-trunc') ? repository : tags;
  });

  assertEquals(await ListImageIds.execute({ docker, selection: { all: true } }), {
    outcome: all,
    ids: ['sha256:11', 'sha256:22'],
  });

  assertEquals(await ListImageIds.execute({ docker, selection: { repository: 'app' } }), {
    outcome: repository,
    ids: ['sha256:11', 'sha256:11'],
  });

  assertEquals(await ListImageIds.execute({ docker, selection: { reference: 'app:latest' } }), {
    outcome: reference,
    ids: ['abc'],
  });

  assertEquals(await ListImageTags.execute({ docker, repository: 'app' }), {
    outcome: tags,
    tags: ['latest', 'older'],
  });

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      ['image', 'ls', '--all', '--no-trunc', '--format', '{{.ID}}'],
      ['image', 'ls', '--no-trunc', '--format', '{{.ID}}\t{{.Tag}}', 'app'],
      ['image', 'ls', '--quiet', 'app:latest'],
      ['image', 'ls', '--format', '{{.Tag}}', 'app'],
    ],
  );
});

Deno.test(
  'Docker reads image sizes, tags, dates and contents with the original formats',
  async () => {
    const sizes = outcome({
      stdout: 'sha256:11\t1024\t["app:1"]\t{"team":"one"}\nsha256:22\t2048\tnull\tnull\n',
    });

    const times = outcome({
      stdout:
        'sha256:11\t["app:1"]\t"2026-01-02T00:00:00Z"\t2026-01-01T00:00:00Z\t{"team":"one"}\n',
    });

    const { docker, requests } = dockerAnswering(({ argv }) => {
      if (argv[3].includes('.Size')) {
        return sizes;
      }

      return argv[3].includes('.LastTagTime') ? times : outcome({ stdout: '["layer"]\t{}\n' });
    });

    const described = await FetchImageSizes.execute({ docker, ids: ['sha256:11', 'sha256:22'] });

    assertEquals(described.outcome, sizes);
    assertEquals(
      [...described.images],
      [
        { id: 'sha256:11', sizeBytes: 1024, tags: ['app:1'], labels: { team: 'one' } },
        { id: 'sha256:22', sizeBytes: 2048, tags: [], labels: {} },
      ],
    );

    assertEquals(await FetchImageTagTimes.execute({ docker, ids: ['sha256:11'] }), [
      { tags: ['app:1'], tagged: 1767312000000, created: 1767225600000, labels: { team: 'one' } },
    ]);

    assertEquals(await FetchImageContent.execute({ docker, name: 'app:1' }), '["layer"]\t{}');
    assertEquals(
      requests.map(({ argv }) => argv),
      [
        [
          'image',
          'inspect',
          '--format',
          '{{.Id}}\t{{.Size}}\t{{json .RepoTags}}\t{{json (index .Config "Labels")}}',
          'sha256:11',
          'sha256:22',
        ],
        [
          'image',
          'inspect',
          '--format',
          '{{.Id}}\t{{json .RepoTags}}\t{{json .Metadata.LastTagTime}}\t{{.Created}}\t{{json (index .Config "Labels")}}',
          'sha256:11',
        ],
        ['image', 'inspect', '--format', '{{json .RootFS.Layers}}\t{{json .Config}}', 'app:1'],
      ],
    );
  },
);

Deno.test(
  'Docker distinguishes a refused image batch from a best-effort command that timed out',
  async () => {
    const refused = outcome({ exitCode: 1, stderr: 'No such image' });
    const { docker } = dockerAnswering(() => refused);

    assertEquals(await FetchImageTagTimes.execute({ docker, ids: ['gone'], bestEffort: true }), []);
    assertEquals(await FetchImageContent.execute({ docker, name: 'gone', bestEffort: true }), null);
    assertEquals(await ListImageTags.execute({ docker, repository: 'gone' }), {
      outcome: refused,
      tags: [],
    });

    const timedOut = dockerAnswering(() => outcome({ exitCode: null, timedOut: true })).docker;

    assertEquals(
      await FetchImageTagTimes.execute({ docker: timedOut, ids: ['gone'], bestEffort: true }),
      null,
    );

    assertEquals(
      await ListImageIds.execute({
        docker: timedOut,
        selection: { repository: 'gone' },
        bestEffort: true,
      }),
      null,
    );

    assertEquals(
      await PruneBuildCache.execute({ docker: timedOut, unusedForHours: 24, bestEffort: true }),
      null,
    );

    assertEquals(
      await RemoveImages.execute({
        docker: timedOut,
        ids: ['gone'],
        output: 'outcome',
        bestEffort: true,
      }),
      null,
    );

    const error = await assertRejects(
      () => PruneBuildCache.execute({ docker: timedOut, unusedForHours: 24 }),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'operation_timeout' }]);
  },
);

Deno.test(
  'Docker tags and removes image references, prunes build cache and quotes manual commands',
  async () => {
    const response = outcome({ stdout: 'done\n' });
    const { docker, requests } = dockerAnswering(() => response);

    assertEquals(
      await TagImage.execute({ docker, source: 'app:base', target: 'app:new' }),
      response,
    );

    assertEquals(
      await RemoveImages.execute({ docker, ids: ['app:old', 'app:new'], output: 'outcome' }),
      response,
    );

    assertEquals(
      await RemoveImages.execute({ docker, ids: ['app:base'], force: true, output: 'outcome' }),
      response,
    );

    assertEquals(await PruneBuildCache.execute({ docker, unusedForHours: 24 }), response);

    assertEquals(
      await FetchImageRemovalCommand.execute({ references: ['app:old', "some'tag"] }),
      "docker image rm 'app:old' 'some'\\''tag'",
    );

    assertEquals(
      requests.map(({ argv }) => argv),
      [
        ['image', 'tag', 'app:base', 'app:new'],
        ['image', 'rm', 'app:old', 'app:new'],
        ['image', 'rm', '--force', 'app:base'],
        ['builder', 'prune', '--filter', 'until=24h', '-f'],
      ],
    );
  },
);

Deno.test(
  'Docker.RemoveVolumes lets the caller keep its refusal details while using volume removal argv',
  async () => {
    const response = outcome({ exitCode: 1, stderr: 'volume is in use' });
    const { docker, requests } = dockerAnswering(() => response);
    const refusals: (typeof response)[] = [];

    assertEquals(
      await RemoveVolumes.execute({
        docker,
        names: ['data'],
        onRefusal: (refused) => refusals.push(refused),
      }),
      [false],
    );

    assertEquals(refusals, [response]);
    assertEquals(
      requests.map(({ argv }) => argv),
      [['volume', 'rm', 'data']],
    );
  },
);
