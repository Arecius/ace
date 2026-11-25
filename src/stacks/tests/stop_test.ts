import { assertEquals, assertRejects } from '@std/assert';
import { Rejection, succeed } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import { createStop } from '@/stacks/operations/stop.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

const context = { workspaceName: 'feature' } as DerivedContext;
const invocation = { model: { services: { web: {}, db: {} } } };

function stopping({ exitCode = 0, refusal = null as string | null } = {}) {
  const commands: string[][] = [];
  const events: string[] = [];

  const compose = {
    prepare: () =>
      refusal ? Promise.reject(new Rejection([refusal])) : Promise.resolve(invocation),
    command: ({ argv }: { argv: string[] }) => {
      commands.push(argv);

      return Promise.resolve(
        succeed({ exitCode, stdout: '', stderr: exitCode ? 'no such container' : '' }),
      );
    },
  } as unknown as Compose;

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: ({ event }) => {
      events.push(event as string);
    },
  };

  return { Stop: createStop({ compose, trace }), commands, events };
}

Deno.test('Stacks.Stop stops the named services, or every declared one', async () => {
  const named = stopping();

  assertEquals(await named.Stop.execute({ context, services: ['db'] }), { services: ['db'] });
  assertEquals(named.commands, [['stop', 'db']]);
  assertEquals(named.events, ['started', 'completed']);

  const all = stopping();

  assertEquals(await all.Stop.execute({ context, services: [] }), { services: ['web', 'db'] });
  assertEquals(all.commands, [['stop']]);
});

Deno.test(
  'Stacks.Stop rejects a service the model does not declare before Compose runs',
  async () => {
    const { Stop, commands, events } = stopping();

    const rejection = await assertRejects(
      () => Stop.execute({ context, services: ['web', 'ghost'] }),
      Rejection,
    );

    assertEquals(rejection.errors, ['service_unknown']);
    assertEquals(commands, []);
    assertEquals(events, ['started', 'rejected']);
  },
);

Deno.test('Stacks.Stop passes on the refusal of the Compose model and of Compose', async () => {
  const unprepared = stopping({ refusal: 'compose_output_invalid' });

  const invalid = await assertRejects(
    () => unprepared.Stop.execute({ context, services: [] }),
    Rejection,
  );

  assertEquals(invalid.errors, ['compose_output_invalid']);
  assertEquals(unprepared.commands, []);

  const refusing = stopping({ exitCode: 1 });

  const refused = await assertRejects(
    () => refusing.Stop.execute({ context, services: ['web'] }),
    Rejection,
  );

  assertEquals(refused.errors, ['compose_failed']);
  assertEquals(refused.fields, { childExitCode: 1 });
  assertEquals(refused.details, {
    stderr: 'no such container',
    exitCode: 1,
    truncated: false,
    tool: 'docker compose',
  });
});
