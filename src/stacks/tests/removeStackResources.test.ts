import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { RemoveStackResources } from '@/stacks/operations/removeStackResources.ts';
import { composeProject, fakeDocker } from './fakes.ts';

const input = {
  composeProject,
  workspace: 'feature',
  containers: [],
  names: { containers: ['web'], networks: ['net'], volumes: ['data'] },
};

Deno.test('Stacks.RemoveStackResources removes an unrouted stack in dependency order', async () => {
  const { docker, calls } = fakeDocker();

  assertEquals(await RemoveStackResources.execute({ ...input, docker }), { hadProxyRoutes: false });
  assertEquals(calls, [
    ['rm', '--force', 'web'],
    ['network', 'rm', 'net'],
    ['volume', 'rm', 'data'],
  ]);
});

Deno.test(
  'Stacks.RemoveStackResources stops on a refusal without removing later objects',
  async () => {
    for (const [stderr, id] of [
      ['network is in use', 'docker_remove_failed'],
      ['permission denied', 'permission_denied'],
    ]) {
      const { docker, calls } = fakeDocker({
        answer: ([kind]) => (kind === 'network' ? { exitCode: 1, stderr } : undefined),
      });

      const failure = await assertRejects(
        () => RemoveStackResources.execute({ ...input, docker }),
        Rejection,
      );

      assertEquals(failure.errors, [{ id }]);
      assertEquals(calls, [
        ['rm', '--force', 'web'],
        ['network', 'rm', 'net'],
      ]);
    }
  },
);
