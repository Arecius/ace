import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import { createUpCheck } from '@/stacks/operations/up.ts';
import { container, contextOf, fakeCompose, fakeInspection, modelOf, tracing } from './fakes.ts';

const context = contextOf();

const model = modelOf({
  web: { depends_on: { migrate: { condition: 'service_completed_successfully' } } },
  migrate: {},
});

Deno.test(
  'Stacks.UpCheck finds nothing running in a stack with no container, or a part',
  async () => {
    const { trace, events } = tracing();
    const unprepared = fakeCompose({ refusal: 'compose_must_not_run' });

    await createUpCheck({
      compose: unprepared.compose,
      inspection: fakeInspection(),
      trace,
    }).execute({ context, services: [] });

    assertEquals(events, ['Stacks.UpCheck started', 'Stacks.UpCheck completed']);

    await createUpCheck({
      compose: fakeCompose({ model }).compose,
      inspection: fakeInspection([container('web')]),
      trace,
    }).execute({ context, services: [] });
  },
);

Deno.test('Stacks.UpCheck rejects when every service up would start already runs', async () => {
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () =>
      createUpCheck({
        compose: fakeCompose({ model }).compose,
        inspection: fakeInspection([
          container('web'),
          container('migrate', { Status: 'exited', ExitCode: 0 }),
        ]),
        trace,
      }).execute({ context, services: [] }),
    Rejection,
  );

  assertEquals(rejection.errors, [
    { id: 'stack_already_running', workspace: 'feature', services: 'migrate,web' },
  ]);

  assertEquals(events, ['Stacks.UpCheck started', 'Stacks.UpCheck rejected']);
});

Deno.test('Stacks.UpCheck leaves what it cannot answer for up to report', async () => {
  const { trace, events } = tracing();
  const inspection = fakeInspection([container('web')]);

  await createUpCheck({
    compose: fakeCompose({ refusal: 'compose_output_invalid' }).compose,
    inspection,
    trace,
  }).execute({ context, services: [] });

  await createUpCheck({ compose: fakeCompose({ model }).compose, inspection, trace }).execute({
    context,
    services: ['ghost'],
  });

  assertEquals(events, [
    'Stacks.UpCheck started',
    'Stacks.UpCheck completed',
    'Stacks.UpCheck started',
    'Stacks.UpCheck completed',
  ]);
});

Deno.test('Stacks.UpCheck hands on the exit code of a Compose that refused to render', async () => {
  const { trace } = tracing();

  const compose = {
    prepare: () =>
      Promise.reject(new Rejection(['compose_failed'], { fields: { childExitCode: 17 } })),
  } as unknown as Compose;

  const inspection = fakeInspection([container('web')]);

  assertEquals(
    await createUpCheck({ compose, inspection, trace }).execute({ context, services: [] }),
    { childExitCode: 17 },
  );

  // Any other refusal leaves nothing to hand on.
  assertEquals(
    await createUpCheck({
      compose: fakeCompose({ refusal: 'compose_output_invalid' }).compose,
      inspection,
      trace,
    }).execute({ context, services: [] }),
    {},
  );

  assertEquals(trace.report, {});
});
