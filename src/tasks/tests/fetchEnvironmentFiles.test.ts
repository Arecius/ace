import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { FetchEnvironmentFiles } from '@/tasks/operations/fetchEnvironmentFiles.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

Deno.test('Tasks.FetchEnvironmentFiles returns each dotenv file in order', async () => {
  const folder = await Deno.makeTempDir({ dir: testRoot });
  const first = join(folder, 'first.env');
  const second = join(folder, 'second.env');

  try {
    await Deno.writeTextFile(first, 'MODE=one\nQUOTED="two words"\n');
    await Deno.writeTextFile(second, 'MODE=two\n');

    assertEquals(await FetchEnvironmentFiles.execute({ paths: [first, second] }), [
      { MODE: 'one', QUOTED: 'two words' },
      { MODE: 'two' },
    ]);
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test('Tasks.FetchEnvironmentFiles distinguishes file and dotenv refusals', async () => {
  const folder = await Deno.makeTempDir({ dir: testRoot });
  const malformed = join(folder, 'malformed.env');
  const unreadable = join(folder, 'unreadable.env');

  try {
    await Deno.writeTextFile(malformed, 'no equals sign\n');
    await Deno.writeTextFile(unreadable, 'MODE=one\n', { mode: 0o000 });

    const cases = [
      { path: join(folder, 'absent.env'), id: 'environment_file_missing' },
      { path: folder, id: 'environment_file_unreadable' },
      { path: malformed, id: 'dotenv_malformed' },
    ];

    if ((await Deno.stat(folder)).uid) {
      cases.push({ path: unreadable, id: 'permission_required' });
    }

    for (const { path, id } of cases) {
      const error = await assertRejects(
        () => FetchEnvironmentFiles.execute({ paths: [path] }),
        Rejection,
      );

      assertEquals(error.errors, [{ id }]);
    }
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});
