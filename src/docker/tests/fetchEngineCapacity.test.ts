import { assert, assertEquals } from '@std/assert';
import { succeed } from '@/core/operation.ts';
import { createDocker } from '@/docker/lib/client.ts';
import { FetchEngineCapacity } from '@/docker/operations/fetchEngineCapacity.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { resultOf } from '../../../tests/helpers/result.ts';
import { recordingRunner } from './recordingRunner.ts';

Deno.test('engine capacity reads NCPU and MemTotal from docker info', async () => {
  const { runner, requests } = recordingRunner(() =>
    outcome({ stdout: '{"cpus":16,"memoryBytes":49565007872}\n' }),
  );

  const docker = createDocker({ runner, signal: new AbortController().signal });

  assertEquals(
    await resultOf(() => FetchEngineCapacity.execute({ docker })),
    succeed({ cpus: 16, memoryBytes: 49565007872 }),
  );

  assertEquals(
    requests.map((request) => [request.executable, ...request.argv]),
    [['docker', 'info', '--format', '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}}}']],
  );
});

Deno.test('engine capacity refuses a failed or unreadable docker info', async () => {
  const { signal } = new AbortController();

  const capacity = (respond: () => ProcessOutcome) =>
    resultOf(() =>
      FetchEngineCapacity.execute({
        docker: createDocker({ runner: recordingRunner(respond).runner, signal }),
      }),
    );

  const down = await capacity(() =>
    outcome({ exitCode: 1, stderr: 'Cannot connect to the Docker daemon' }),
  );

  assert(!down.success);
  assertEquals(down.errors, [{ id: 'docker_info_failed' }]);

  const denied = await capacity(() => outcome({ exitCode: 1, stderr: 'permission denied' }));

  assert(!denied.success);
  assertEquals(denied.errors, [{ id: 'permission_denied' }]);

  for (const stdout of ['', 'not json', '{"cpus":0,"memoryBytes":1}', '{"cpus":2}']) {
    const unreadable = await capacity(() => outcome({ stdout }));

    assert(!unreadable.success, stdout);
    assertEquals(unreadable.errors, [{ id: 'docker_output_invalid' }], stdout);
  }
});
