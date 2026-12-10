import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { Derive } from '@/stacks/operations/derive.ts';
import { fakeCompose, tracing } from '@/stacks/tests/fakes.ts';
import { PrepareUp } from '@/workspaces/operations/prepareUp.ts';
import { dependencies } from '@/workspaces/tests/childOperationFakes.ts';
import { withProject } from '@/workspaces/tests/fakes.ts';

Deno.test('PrepareUp sets up a project and passes a setup refusal', () =>
  withProject(async ({ primary }) => {
    const deps = dependencies();

    const context = await runWithTrace(tracing().trace, async () =>
      Derive.execute({
        inspection: deps.inspection,
        resolved: await Select.execute({ directory: primary }),
      }),
    );

    const input = {
      ...deps,
      compose: fakeCompose().compose,
      context,
      created: true,
      directory: primary,
      branches: {},
      services: [],
      build: false,
      confirmSeedCopy: false,
    };

    assertEquals(await runWithTrace(tracing().trace, () => PrepareUp.execute(input)), {
      setup: { cloned: [], environmentFiles: [] },
    });

    const cancelled = new AbortController();
    cancelled.abort();

    const error = await assertRejects(
      () =>
        runWithTrace(tracing().trace, () =>
          PrepareUp.execute({ ...input, signal: cancelled.signal }),
        ),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'operation_cancelled' }]);
  }),
);
