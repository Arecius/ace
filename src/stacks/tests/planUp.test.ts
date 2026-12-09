import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { PlanUp } from '@/stacks/operations/planUp.ts';
import { contextOf, fakeCompose, modelOf, tracing } from './fakes.ts';

const model = modelOf({ web: { image: 'web' } });

async function inProject(run: (root: string) => Promise<void>): Promise<void> {
  const base = join(Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests', 'plan-up');

  await Deno.mkdir(base, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: base }));

  try {
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function contextIn(root: string) {
  const context = contextOf({
    repositories: { lib: { path: 'lib', remote: 'https://example.com/lib.git' } },
  });

  const project = { manifest: context.manifest, root, directory: root } as Project;

  return { ...context, project, projectRoot: root };
}

Deno.test('Stacks.PlanUp gives the stack plan with the setup plan as setup', async () => {
  await inProject(async (root) => {
    const { compose } = fakeCompose({ model });
    const { trace, events } = tracing();
    const context = contextIn(root);

    const planned = await runWithTrace(trace, () =>
      PlanUp.execute({ compose, context, services: [] }),
    );

    assertEquals(planned.roots, ['web']);
    assertEquals(planned.setup, { repositories: ['lib'], environmentFiles: [] });
    assertEquals(events, [
      'Stacks.PlanUp started',
      'Stacks.Plan started',
      'Stacks.Prepare started',
      'Docker.FetchComposeModel started',
      'Docker.FetchComposeModel completed',
      'Stacks.Prepare completed',
      'Stacks.Plan completed',
      'Projects.Setup.Plan started',
      'Projects.Setup.Plan completed',
      'Stacks.PlanUp completed',
    ]);
  });
});

Deno.test('a refusal of the stack plan passes through before the setup is planned', async () => {
  await inProject(async (root) => {
    const { compose } = fakeCompose({ model });
    const { trace, events } = tracing();
    const context = contextIn(root);

    const error = await assertRejects(
      () =>
        runWithTrace(trace, () => PlanUp.execute({ compose, context, services: ['all', 'web'] })),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'arguments_invalid' }]);
    assertEquals(events, [
      'Stacks.PlanUp started',
      'Stacks.Plan started',
      'Stacks.Plan rejected',
      'Stacks.PlanUp rejected',
    ]);
  });
});
