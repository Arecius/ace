import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { UpCheck } from '@/stacks/operations/upCheck.ts';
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

    await runWithTrace(trace, () =>
      UpCheck.execute({
        compose: unprepared.compose,
        inspection: fakeInspection(),
        context,
        services: [],
      }),
    );

    assertEquals(events, [
      'Stacks.UpCheck started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Stacks.UpCheck completed',
    ]);

    await UpCheck.execute({
      compose: fakeCompose({ model }).compose,
      inspection: fakeInspection([container('web')]),
      context,
      services: [],
    });
  },
);

Deno.test('Stacks.UpCheck rejects when every service up would start already runs', async () => {
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        UpCheck.execute({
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
    'Stacks.UpCheck started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.UpCheck rejected',
  ]);
});

Deno.test('Stacks.UpCheck leaves what it cannot answer for up to report', async () => {
  const { trace, events } = tracing();
  const inspection = fakeInspection([container('web')]);

  await runWithTrace(trace, async () => {
    await UpCheck.execute({
      compose: fakeCompose({ refusal: 'compose_output_invalid' }).compose,
      inspection,
      context,
      services: [],
    });

    await UpCheck.execute({
      compose: fakeCompose({ model }).compose,
      inspection,
      context,
      services: ['ghost'],
    });
  });

  assertEquals(events, [
    'Stacks.UpCheck started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel rejected',
    'Stacks.Prepare rejected',
    'Stacks.UpCheck completed',
    'Stacks.UpCheck started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Stacks.UpCheck completed',
  ]);
});

Deno.test('Stacks.UpCheck hands on the exit code of a Compose that refused to render', async () => {
  const { trace } = tracing();

  const { compose } = fakeCompose({ refusal: 'compose_failed', modelExitCode: 17 });

  const inspection = fakeInspection([container('web')]);

  assertEquals(
    await runWithTrace(trace, () =>
      UpCheck.execute({ compose, inspection, context, services: [] }),
    ),
    { childExitCode: 17 },
  );

  // Any other refusal leaves nothing to hand on.
  assertEquals(
    await runWithTrace(trace, () =>
      UpCheck.execute({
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
