import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import type { Notice } from '@/core/notice.ts';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import { readHolders } from '@/slots/queries/holders.ts';
import { HoldCpus } from '@/stacks/operations/holdCpus.ts';
import { contextOf, fakeDocker, tracing } from './fakes.ts';
import { until, within } from '../../../tests/helpers/deadline.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const owner: SlotOwner = { stack: 'ace-shop-feature-abcd1234', task: 'build web api' };

const context = contextOf({
  services: { web: { buildCpus: 1 }, api: {}, worker: { buildCpus: 5 } },
});

// A Docker with this many cpus; without any, `info` fails and the engine cannot be sized.
const engineOf = (cpus?: number) =>
  fakeDocker({
    answer: ([first]) => {
      if (first !== 'info') {
        return undefined;
      }

      return cpus === undefined
        ? { exitCode: 1, stderr: 'daemon down' }
        : { stdout: `{"cpus":${cpus},"memoryBytes":8000000000}` };
    },
  }).docker;

async function withSlots(run: (slotsDir: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'cpus-' }));

  try {
    await run(join(folder, 'slots'));
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

Deno.test('Stacks.HoldCpus holds the cpus the services want from the pool, until released', () =>
  withSlots(async (slotsDir) => {
    const { trace, events } = tracing();

    const release = await runWithTrace(trace, () =>
      HoldCpus.execute({
        docker: engineOf(8),
        slotsDir: () => slotsDir,
        notice: () => {},
        context,
        services: ['web', 'api'],
        owner,
        wait: true,
      }),
    );

    assertEquals(events, [
      'Stacks.HoldCpus started',
      'Slots.FetchCapacity started',
      'Docker.FetchEngineCapacity started',
      'Docker.FetchEngineCapacity completed',
      'Slots.FetchCapacity completed',
      'Slots.Acquire started',
      'Slots.Acquire completed',
      'Stacks.HoldCpus completed',
    ]);

    // web wants 1 and api the default of 2.
    assertEquals(
      (await readHolders(slotsDir)).map((holder) => [holder.cpus, holder.owner]),
      [[3, owner]],
    );

    await release();

    assertEquals(await readHolders(slotsDir), []);
  }),
);

Deno.test('Stacks.HoldCpus holds no more than the pool has', () =>
  withSlots(async (slotsDir) => {
    // Three quarters of 4 cpus is 3; the worker alone wants 5.
    const release = await HoldCpus.execute({
      docker: engineOf(4),
      slotsDir: () => slotsDir,
      notice: () => {},
      context,
      services: ['worker'],
      owner,
      wait: true,
    });

    assertEquals(
      (await readHolders(slotsDir)).map((holder) => holder.cpus),
      [3],
    );

    await release();
  }),
);

Deno.test('Stacks.HoldCpus waits for nothing when Docker cannot size the pool', () =>
  withSlots(async (slotsDir) => {
    const release = await HoldCpus.execute({
      docker: engineOf(),
      slotsDir: () => slotsDir,
      notice: () => {},
      context,
      services: ['web'],
      owner,
      wait: true,
    });

    await release();

    assertEquals(
      await Deno.stat(slotsDir).then(
        () => true,
        () => false,
      ),
      false,
    );
  }),
);

Deno.test('Stacks.HoldCpus rejects an ACE_HOST_CPUS that is not above zero', () =>
  withSlots(async (slotsDir) => {
    Deno.env.set('ACE_HOST_CPUS', '0');

    try {
      const refused = await assertRejects(
        () =>
          HoldCpus.execute({
            docker: engineOf(8),
            slotsDir: () => slotsDir,
            notice: () => {},
            context,
            services: ['web'],
            owner,
            wait: true,
          }),
        Rejection,
      );

      assertEquals(refused.errors, [{ id: 'host_cpus_invalid' }]);
    } finally {
      Deno.env.delete('ACE_HOST_CPUS');
    }
  }),
);

Deno.test(
  'Stacks.HoldCpus waits for nothing when Docker cannot answer, whatever ACE_HOST_CPUS says',
  () =>
    withSlots(async (slotsDir) => {
      Deno.env.set('ACE_HOST_CPUS', '0');

      try {
        const { trace, events } = tracing();

        const release = await runWithTrace(trace, () =>
          HoldCpus.execute({
            docker: engineOf(),
            slotsDir: () => slotsDir,
            notice: () => {},
            context,
            services: ['web'],
            owner,
            wait: true,
          }),
        );

        await release();

        assertEquals(events, [
          'Stacks.HoldCpus started',
          'Slots.FetchCapacity started',
          'Docker.FetchEngineCapacity started',
          'Docker.FetchEngineCapacity rejected',
          'Slots.FetchCapacity rejected',
          'Stacks.HoldCpus completed',
        ]);
      } finally {
        Deno.env.delete('ACE_HOST_CPUS');
      }
    }),
);

Deno.test(
  'Stacks.HoldCpus says what it waits for, and takes them at once when told not to wait',
  () =>
    withSlots(async (slotsDir) => {
      const notices: Notice[] = [];

      const full = await HoldCpus.execute({
        docker: engineOf(4),
        slotsDir: () => slotsDir,
        notice: () => {},
        context,
        services: ['worker'],
        owner,
        wait: true,
      });

      const waiting = HoldCpus.execute({
        docker: engineOf(4),
        slotsDir: () => slotsDir,
        notice: (notice) => {
          notices.push(notice);
        },
        context,
        services: ['web'],
        owner: { stack: 'ace-shop-other-0000abcd', task: 'build web' },
        wait: true,
      });

      await until('a notice that the build slots are full', () => notices.length > 0);

      assertEquals(notices, [{ id: 'build_slot_waiting', held: 3, capacity: 3 }]);

      await full();

      await (
        await within('a build slot to be freed', waiting)
      )();

      const pressing = await HoldCpus.execute({
        docker: engineOf(4),
        slotsDir: () => slotsDir,
        notice: () => {},
        context,
        services: ['worker'],
        owner,
        wait: false,
      });

      const over = await HoldCpus.execute({
        docker: engineOf(4),
        slotsDir: () => slotsDir,
        notice: () => {},
        context,
        services: ['web'],
        owner,
        wait: false,
      });

      assertEquals((await readHolders(slotsDir)).map((holder) => holder.cpus).sort(), [1, 3]);

      await over();
      await pressing();
    }),
);

Deno.test('Stacks.HoldCpus rejects when cancelled while it waits', () =>
  withSlots(async (slotsDir) => {
    const full = await HoldCpus.execute({
      docker: engineOf(4),
      slotsDir: () => slotsDir,
      notice: () => {},
      context,
      services: ['worker'],
      owner,
      wait: true,
    });

    const controller = new AbortController();
    const notices: Notice[] = [];
    const { trace, events } = tracing();

    const cancelled = assertRejects(
      () =>
        runWithTrace(trace, () =>
          HoldCpus.execute({
            docker: engineOf(4),
            slotsDir: () => slotsDir,
            notice: (notice) => {
              notices.push(notice);
            },
            signal: controller.signal,
            context,
            services: ['web'],
            owner,
            wait: true,
          }),
        ),
      Rejection,
    );

    await until('a notice that the build slots are full', () => notices.length > 0);

    controller.abort();

    const rejection = await cancelled;

    assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(events, [
      'Stacks.HoldCpus started',
      'Slots.FetchCapacity started',
      'Docker.FetchEngineCapacity started',
      'Docker.FetchEngineCapacity completed',
      'Slots.FetchCapacity completed',
      'Slots.Acquire started',
      'Slots.Acquire rejected',
      'Stacks.HoldCpus rejected',
    ]);

    await full();
  }),
);
