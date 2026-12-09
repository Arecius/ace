import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { sizeScript } from '@/volumes/lib/scripts.ts';
import { CopyPaused } from '@/volumes/operations/copyPaused.ts';
import { fakeDocker, runs, verbs } from './fakeDocker.ts';

Deno.test('Volumes.CopyPaused stops and restarts the source around a copy', async () => {
  const fake = fakeDocker();

  const input = {
    docker: fake.tools.docker,
    restartDocker: fake.tools.docker,
    running: ['db'],
    confirmCopy: true,
    source: 'source',
    image: 'image',
    copy: () => Promise.resolve(),
  };

  assertEquals(await CopyPaused.execute(input), ['db']);
  assertEquals(verbs(fake.calls), [`run ${sizeScript}`, 'stop db', 'start db']);
});

Deno.test('Volumes.CopyPaused rejects unsafe or failed copies', async () => {
  const cases = [
    { answer: undefined, confirmCopy: false, id: 'volume_seed_confirmation_required' },
    {
      answer: (a: string[]) => (runs(a, sizeScript) ? { stdout: '1000\n1000\n' } : undefined),
      confirmCopy: true,
      id: 'disk_space_insufficient',
    },
    {
      answer: (a: string[]) => (runs(a, sizeScript) ? { exitCode: 127 } : undefined),
      confirmCopy: true,
      id: 'volume_copy_tool_missing',
    },
    {
      answer: (a: string[]) => (runs(a, sizeScript) ? { stdout: 'bad' } : undefined),
      confirmCopy: true,
      id: 'volume_copy_failed',
    },
    {
      answer: (a: string[]) => (a[0] === 'stop' ? { exitCode: 1 } : undefined),
      confirmCopy: true,
      id: 'volume_seed_source_stop_failed',
    },
    {
      answer: (a: string[]) => (a[0] === 'start' ? { exitCode: 1 } : undefined),
      confirmCopy: true,
      id: 'volume_seed_source_restart_failed',
    },
  ];

  for (const item of cases) {
    const fake = fakeDocker({ answer: item.answer });

    const rejection = await assertRejects(
      () =>
        CopyPaused.execute({
          docker: fake.tools.docker,
          restartDocker: fake.tools.docker,
          running: ['db'],
          confirmCopy: item.confirmCopy,
          source: 'source',
          image: 'image',
          copy: () => Promise.resolve(),
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: item.id }]);
  }
});
