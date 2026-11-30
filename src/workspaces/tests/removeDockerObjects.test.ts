import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { RemoveDockerObjects } from '@/workspaces/operations/removeDockerObjects.ts';
import { fakeDocker } from '@/workspaces/tests/fakes.ts';

Deno.test(
  'Workspaces.RemoveDockerObjects removes objects in order and stops on refusal',
  async () => {
    const input = { containers: ['c'], networks: ['n'], volumes: ['v'], images: ['i'] };
    const successful = fakeDocker();
    await runWithTrace(tracing().trace, () =>
      RemoveDockerObjects.execute({ ...successful, ...input }),
    );

    assertEquals(successful.calls, ['rm --force c', 'network rm n', 'volume rm v', 'image rm i']);

    const failed = fakeDocker({
      answer: ([command]) =>
        command === 'network' ? { exitCode: 1, stderr: 'in use' } : undefined,
    });

    const rejection = await assertRejects(
      () =>
        runWithTrace(tracing().trace, () => RemoveDockerObjects.execute({ ...failed, ...input })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'docker_remove_failed' }]);
    assertEquals(rejection.details, {
      stderr: 'in use',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    });

    assertEquals(failed.calls, ['rm --force c', 'network rm n']);
  },
);
