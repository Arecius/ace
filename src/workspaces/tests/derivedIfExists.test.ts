import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { fakeInspection, tracing } from '@/stacks/tests/fakes.ts';
import { derivedIfExists } from '@/workspaces/queries/derivedIfExists.ts';
import { testRoot, withProject } from '@/workspaces/tests/fakes.ts';

Deno.test('derivedIfExists gives null for a workspace the project lacks', () =>
  withProject(async ({ primary }) => {
    const { trace, events } = tracing();

    const derived = await runWithTrace(trace, () =>
      derivedIfExists(
        { inspection: fakeInspection([]) },
        { directory: primary, workspace: 'gone' },
      ),
    );

    assertEquals(derived, null);
    assertEquals(events.at(-1), 'Workspaces.Select rejected');
    assertEquals(events.includes('Stacks.Derive started'), false);
  }),
);

Deno.test('derivedIfExists passes on any other refusal of the selection', async () => {
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        derivedIfExists(
          { inspection: fakeInspection([]) },
          { directory: join(testRoot, 'no-project-here') },
        ),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'project_required' }]);
  assertEquals(events.at(-1), 'Workspaces.Select rejected');
  assertEquals(events.includes('Stacks.Derive started'), false);
});
