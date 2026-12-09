import { assertEquals } from '@std/assert';
import { createDocker } from '@/docker/lib/client.ts';
import { FetchVolumeSizes } from '@/docker/operations/fetchVolumeSizes.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { recordingRunner } from './recordingRunner.ts';

Deno.test('Docker.FetchVolumeSizes asks once for the sizes Docker can measure', async () => {
  const { runner, requests } = recordingRunner(() =>
    outcome({ stdout: 'shop_data\t1.2GB\ncache\tN/A\nunknown\nother\t3MB\n' }),
  );

  const docker = createDocker({ runner, signal: new AbortController().signal });

  assertEquals(
    await FetchVolumeSizes.execute({ docker }),
    new Map([
      ['shop_data', '1.2GB'],
      ['other', '3MB'],
    ]),
  );

  assertEquals(
    requests.map(({ argv }) => argv),
    [
      [
        'system',
        'df',
        '--verbose',
        '--format',
        '{{range .Volumes}}{{.Name}}{{"\\t"}}{{.Size}}{{println}}{{end}}',
      ],
    ],
  );
});

Deno.test('Docker.FetchVolumeSizes returns an empty map on refusal or timeout', async () => {
  for (const response of [
    outcome({ exitCode: 1, stdout: 'shop_data\t1.2GB\n' }),
    outcome({ exitCode: null, timedOut: true }),
  ]) {
    const { runner } = recordingRunner(() => response);
    const docker = createDocker({ runner, signal: new AbortController().signal });

    assertEquals(await FetchVolumeSizes.execute({ docker }), new Map());
  }
});
