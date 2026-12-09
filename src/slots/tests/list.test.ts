import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { List } from '@/slots/operations/list.ts';

const root = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

// Docker that cannot say its cpus: the pool then has no capacity to report.
const docker = {
  command: () => Promise.reject(new Rejection(['docker_unavailable'])),
} as unknown as Docker;

function tracing() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ event, operation, context }) => {
      events.push(`${operation} ${event} ${JSON.stringify(context)}`);
    },
  };

  return { trace, events };
}

Deno.test(
  'Slots.List reports an empty pool with no capacity when Docker cannot size it',
  async () => {
    const { trace, events } = tracing();
    const dir = await Deno.makeTempDir({ dir: root });

    try {
      const slots = await runWithTrace(trace, () => List.execute({ docker, slotsDir: () => dir }));

      assertEquals(slots, {
        capacity: null,
        held: { cpus: 0, memoryBytes: 0 },
        holders: [],
      });

      assertEquals(events, [
        'Slots.List started {}',
        'Docker.FetchEngineCapacity started {}',
        'Docker.FetchEngineCapacity rejected {"errors":[{"id":"docker_unavailable"}]}',
        'Slots.List completed {}',
      ]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
);

Deno.test('Slots.List rejects a pool folder it cannot read', async () => {
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        List.execute({ docker, slotsDir: () => join(root, 'no-slots', 'a\0b') }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'slot_pool_unusable' }]);
  assertEquals(events, [
    'Slots.List started {}',
    'Docker.FetchEngineCapacity started {}',
    'Docker.FetchEngineCapacity rejected {"errors":[{"id":"docker_unavailable"}]}',
    'Slots.List rejected {"errors":[{"id":"slot_pool_unusable"}]}',
  ]);
});
