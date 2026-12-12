import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { CheckUp } from '@/stacks/operations/checkUp.ts';
import { container, contextOf, fakeCompose, fakeInspection, modelOf, tracing } from './fakes.ts';

const context = contextOf();

const model = modelOf({
  web: { depends_on: { migrate: { condition: 'service_completed_successfully' } } },
  migrate: {},
});

Deno.test(
  'Stacks.CheckUp finds nothing running in a stack with no container, or a part',
  async () => {
    const { trace, events } = tracing();
    const unprepared = fakeCompose({ refusal: 'compose_must_not_run' });

    await runWithTrace(trace, () =>
      CheckUp.execute({
        compose: unprepared.compose,
        inspection: fakeInspection(),
        context,
        services: [],
      }),
    );

    assertEquals(events, [
      'Stacks.CheckUp started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Stacks.CheckUp completed',
    ]);

    await CheckUp.execute({
      compose: fakeCompose({ model }).compose,
      inspection: fakeInspection([container('web')]),
      context,
      services: [],
    });
  },
);

Deno.test('Stacks.CheckUp rejects when every service up would start already runs', async () => {
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        CheckUp.execute({
          compose: fakeCompose({ model }).compose,
          inspection: fakeInspection([
            container('web'),
            container('migrate', { Status: 'exited', ExitCode: 0 }),
          ]),
          context,
          services: [],
        }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [
    { id: 'stack_already_running', workspace: 'feature', services: 'migrate,web' },
  ]);

  assertEquals(events, [
    'Stacks.CheckUp started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.CheckUp rejected',
  ]);
});

Deno.test('Stacks.CheckUp leaves what it cannot answer for up to report', async () => {
  const { trace, events } = tracing();
  const inspection = fakeInspection([container('web')]);

  await runWithTrace(trace, async () => {
    await CheckUp.execute({
      compose: fakeCompose({ refusal: 'compose_output_invalid' }).compose,
      inspection,
      context,
      services: [],
    });

    await CheckUp.execute({
      compose: fakeCompose({ model }).compose,
      inspection,
      context,
      services: ['ghost'],
    });
  });

  assertEquals(events, [
    'Stacks.CheckUp started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel rejected',
    'Stacks.Prepare rejected',
    'Stacks.CheckUp completed',
    'Stacks.CheckUp started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Stacks.CheckUp completed',
  ]);
});

Deno.test('Stacks.CheckUp hands on the exit code of a Compose that refused to render', async () => {
  const { trace } = tracing();

  const { compose } = fakeCompose({ refusal: 'compose_failed', modelExitCode: 17 });

  const inspection = fakeInspection([container('web')]);

  assertEquals(
    await runWithTrace(trace, () =>
      CheckUp.execute({ compose, inspection, context, services: [] }),
    ),
    { childExitCode: 17 },
  );

  // Any other refusal leaves nothing to hand on.
  assertEquals(
    await runWithTrace(trace, () =>
      CheckUp.execute({
        compose: fakeCompose({ refusal: 'compose_output_invalid' }).compose,
        inspection,
        context,
        services: [],
      }),
    ),
    {},
  );

  assertEquals(trace.report, {});
});
