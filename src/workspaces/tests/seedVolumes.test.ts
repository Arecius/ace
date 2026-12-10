import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { tracing, contextOf, fakeCompose, modelOf } from '@/stacks/tests/fakes.ts';
import { dependencies } from '@/workspaces/tests/childOperationFakes.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { Derive } from '@/stacks/operations/derive.ts';
import { withProject } from '@/workspaces/tests/fakes.ts';
import { SeedWorkspaceVolumes } from '@/workspaces/operations/seedVolumes.ts';

Deno.test('SeedVolumes skips volumes without sources and passes Compose refusals', async () => {
  const deps = dependencies();

  const input = {
    ...deps,
    compose: fakeCompose().compose,
    context: contextOf(),
    directory: '/work/shop',
    confirmSeedCopy: false,
  };

  assertEquals(await runWithTrace(tracing().trace, () => SeedWorkspaceVolumes.execute(input)), []);
  const context = contextOf({ resources: { volumes: { data: { seed: 'default' } } } });

  const error = await assertRejects(
    () =>
      runWithTrace(tracing().trace, () =>
        SeedWorkspaceVolumes.execute({
          ...input,
          context,
          compose: fakeCompose({ refusal: 'compose_failed' }).compose,
        }),
      ),
    Rejection,
  );

  assertEquals(error.errors, [{ id: 'compose_failed' }]);
});

Deno.test('SeedVolumes uses the selected source and passes seed validation', () =>
  withProject(
    async ({ primary }) => {
      const deps = dependencies();

      const context = await runWithTrace(tracing().trace, async () =>
        Derive.execute({
          inspection: deps.inspection,
          resolved: await Select.execute({ directory: primary, workspace: 'feature' }),
        }),
      );

      const input = {
        ...deps,
        compose: fakeCompose({
          model: (project) => modelOf({ web: {} }, { data: { name: `${project}_data` } }),
        }).compose,
        context,
        directory: primary,
        confirmSeedCopy: false,
      };

      const seeded = await runWithTrace(tracing().trace, () => SeedWorkspaceVolumes.execute(input));
      assertEquals(seeded, [
        {
          key: 'data',
          target: `${context.composeProject}_data`,
          from: 'default',
          source: null,
          strategy: null,
          paused: [],
        },
      ]);

      const error = await assertRejects(
        () =>
          runWithTrace(tracing().trace, () =>
            SeedWorkspaceVolumes.execute({ ...input, context: { ...context, composeProject: '' } }),
          ),
        Rejection,
      );

      assertEquals(error.errors, [{ id: 'volume_seed_invalid' }]);
    },
    { manifest: ['resources: { volumes: { data: { seed: default } } }'], composeFiles: true },
  ),
);
