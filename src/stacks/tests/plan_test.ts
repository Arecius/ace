import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { createPlan } from '@/stacks/operations/plan.ts';
import { contextOf, fakeCompose, modelOf, tracing } from './fakes.ts';

const model = modelOf({
  web: { build: '.', depends_on: ['db'] },
  db: { image: 'postgres' },
  worker: { image: 'worker' },
});

const ports = [{ key: 'web', port: 20001 }];

Deno.test('Stacks.Plan gives what the default services, or the named ones, need', async () => {
  const { compose } = fakeCompose({ model });
  const { trace, events } = tracing();
  const context = contextOf({}, { ports });
  const Plan = createPlan({ compose, trace });

  const expected = {
    roots: ['web'],
    runtime: ['db', 'web'],
    builds: ['web'],
    repositories: [],
    ports,
  };

  assertEquals(await Plan.execute({ context, services: [] }), expected);
  assertEquals(events, ['Stacks.Plan started', 'Stacks.Plan completed']);
  assertEquals(await Plan.execute({ context, services: ['all'] }), expected);

  assertEquals(await Plan.execute({ context, services: ['worker'] }), {
    roots: ['worker'],
    runtime: ['worker'],
    builds: [],
    repositories: [],
    ports,
  });
});

Deno.test('Stacks.Plan names the missing Compose files without asking Compose', async () => {
  const { compose } = fakeCompose({ refusal: 'compose_must_not_run' });

  const context = contextOf(
    {},
    {
      ports,
      project: {
        root: '/work/shop',
        directory: '/work/shop',
        unresolvedDefinitions: ['api/compose.yaml'],
      } as never,
    },
  );

  assertEquals(
    await createPlan({ compose, trace: tracing().trace }).execute({ context, services: ['db'] }),
    {
      roots: ['db'],
      runtime: [],
      builds: [],
      repositories: [],
      ports,
      unresolved: [{ id: 'definition_missing', path: 'api/compose.yaml' }],
    },
  );
});

Deno.test('Stacks.Plan rejects `all` named together with services', async () => {
  const { compose } = fakeCompose({ model });
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => createPlan({ compose, trace }).execute({ context: contextOf(), services: ['all', 'db'] }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'arguments_invalid' }]);
  assertEquals(events, ['Stacks.Plan started', 'Stacks.Plan rejected']);
});

Deno.test('Stacks.Plan passes on the refusal of the Compose model and of the planner', async () => {
  const unprepared = fakeCompose({ refusal: 'compose_output_invalid' });

  const invalid = await assertRejects(
    () =>
      createPlan({ compose: unprepared.compose, trace: tracing().trace }).execute({
        context: contextOf(),
        services: [],
      }),
    Rejection,
  );

  assertEquals(invalid.errors, [{ id: 'compose_output_invalid' }]);

  const unknown = await assertRejects(
    () =>
      createPlan({ compose: fakeCompose({ model }).compose, trace: tracing().trace }).execute({
        context: contextOf(),
        services: ['ghost'],
      }),
    Rejection,
  );

  assertEquals(unknown.errors, [{ id: 'service_unknown' }]);
});
