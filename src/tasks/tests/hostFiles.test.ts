import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { resolveHostFiles } from '@/tasks/lib/hostFiles.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

async function places() {
  const folder = await Deno.makeTempDir({ dir: testRoot });
  const project = join(folder, 'project');
  const downloads = join(folder, 'downloads');

  await Deno.mkdir(join(project, 'data'), { recursive: true });
  await Deno.mkdir(join(downloads, 'reports'), { recursive: true });
  await Deno.writeTextFile(join(project, 'data', 'cat.csv'), 'cat\n');
  await Deno.writeTextFile(join(downloads, 'dog.csv'), 'dog\n');
  await Deno.writeTextFile(join(downloads, '-flag'), 'flag\n');
  await Deno.writeTextFile(join(downloads, 'a:b.csv'), 'colon\n');

  return { folder, project, downloads, place: { directory: downloads, inside: [project] } };
}

Deno.test(
  'a file or folder of the machine outside the project is mounted at its own path',
  async () => {
    const { folder, project, downloads, place } = await places();

    try {
      assertEquals(
        await resolveHostFiles(
          [
            'script/x.rb',
            'dog.csv',
            join(downloads, 'dog.csv'),
            'reports',
            '2324',
            '-flag',
            join(project, 'data', 'cat.csv'),
            project,
          ],
          place,
          true,
        ),
        {
          forwarded: [
            'script/x.rb',
            join(downloads, 'dog.csv'),
            join(downloads, 'dog.csv'),
            join(downloads, 'reports'),
            '2324',
            '-flag',
            join(project, 'data', 'cat.csv'),
            project,
          ],
          mounts: [
            { path: join(downloads, 'dog.csv'), readOnly: true },
            { path: join(downloads, 'reports'), readOnly: true },
          ],
        },
      );

      assertEquals(await resolveHostFiles(['dog.csv'], place, false), {
        forwarded: [join(downloads, 'dog.csv')],
        mounts: [{ path: join(downloads, 'dog.csv'), readOnly: false }],
      });

      assertEquals(await resolveHostFiles([], place, true), { forwarded: [], mounts: [] });
    } finally {
      await Deno.remove(folder, { recursive: true });
    }
  },
);

Deno.test('a file to mount with a colon in its path is host_file_path_invalid', async () => {
  const { folder, place } = await places();

  try {
    const refusal = await assertRejects(
      () => resolveHostFiles(['dog.csv', 'a:b.csv'], place, true),
      Rejection,
    );

    assertEquals(refusal.errors, [{ id: 'host_file_path_invalid' }]);
    // A word with a colon that names no file is an argument like any other.
    assertEquals(await resolveHostFiles(['key:value'], place, true), {
      forwarded: ['key:value'],
      mounts: [],
    });
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});
