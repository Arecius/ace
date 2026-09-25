import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { createProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { resolveContext } from '@/projects/resolve.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';

Deno.test(
  'directory creation composes source, identity, registry and context isolation',
  async () => {
    await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

    const root = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(root, 'state'));
    const primary = join(root, 'primary');

    const trace: Trace = {
      invocationId: crypto.randomUUID(),
      projectId: null,
      workspaceId: null,
      report: {},
      emit: () => {},
    };

    try {
      await Deno.mkdir(primary);
      await Deno.writeTextFile(
        join(primary, 'ace.yaml'),
        [
          'schemaVersion: 1',
          'project: { id: creation-fixture }',
          'compose: { files: [compose.yaml] }',
          'defaults: { services: [web] }',
          'ports: { web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 21800 } }',
        ].join('\n'),
      );

      await Deno.writeTextFile(
        join(primary, 'compose.yaml'),
        'services:\n  web:\n    image: nginx\n',
      );

      await Deno.writeTextFile(join(primary, 'private.txt'), 'never copy this');

      const registered = await createRegister({ state, trace }).execute({
        manifestPath: join(primary, 'ace.yaml'),
      });

      assert(registered.success);

      const context = await resolveContext({ state, cwd: primary, environment: {} });
      assert(context.success);

      const source = createSourceMaterializer({
        state,
        trace,
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      });

      const Create = createCreate({
        state,
        trace,
        source,
        inspectHost: () =>
          Promise.resolve(succeed({ daemonId: 'fixture-daemon', local: true, bindings: [] })),
        normalize: (...args) => {
          assertEquals(args[2].length, 1);

          return Promise.resolve(
            succeed(ComposeSchema.parse({ services: { web: { image: 'nginx' } } })),
          );
        },
        available: () => Promise.resolve(true),
      });

      const first = await Create.execute({
        ...context.data,
        name: 'red',
        root: join(root, 'red'),
        services: [],
        profiles: [],
      });

      const second = await Create.execute({
        ...context.data,
        name: 'blue',
        root: join(root, 'blue'),
      });

      assert(first.success);
      assert(second.success);
      assertEquals(first.data.state, 'ready');
      assertEquals(first.data.selectedServices, ['web']);
      assertNotEquals(first.data.id, second.data.id);
      assertNotEquals(first.data.composeProject, second.data.composeProject);

      const registry = await state.read();
      assert(registry.success);
      assertEquals(registry.data.reservations.length, 2);
      assertNotEquals(registry.data.reservations[0].port, registry.data.reservations[1].port);
      assertEquals(
        await Deno.readTextFile(join(root, 'red', 'compose.yaml')),
        await Deno.readTextFile(join(primary, 'compose.yaml')),
      );

      const files = [];

      for await (const entry of Deno.readDir(join(root, 'red'))) {
        files.push(entry.name);
      }

      assertEquals(files.includes('private.txt'), false);

      const selected = await resolveContext({ state, cwd: join(root, 'red'), environment: {} });
      assert(selected.success);
      assertEquals(selected.data.workspace?.id, first.data.id);
      assertEquals(selected.data.project.manifestPath, join(root, 'red', 'ace.yaml'));

      const duplicate = await Create.execute({
        ...context.data,
        name: 'red',
        root: join(root, 'other'),
      });

      assertEquals(duplicate, { success: false, errors: ['workspace_exists'] });

      const expanded = await Create.execute({
        ...context.data,
        name: 'red',
        root: join(root, 'red'),
        services: ['web'],
        expand: true,
      });

      assert(expanded.success);
      assertEquals(expanded.data.id, first.data.id);

      const defaultWorkspace = await Create.execute({
        ...context.data,
        name: 'default',
        root: primary,
      });

      assert(defaultWorkspace.success);
      assertEquals(defaultWorkspace.data.root, primary);

      const primaryFiles = [];

      for await (const entry of Deno.readDir(primary)) {
        primaryFiles.push(entry.name);
      }

      assertEquals(primaryFiles.includes('.ace'), false);

      const occupied = join(root, 'occupied');
      await Deno.mkdir(occupied);
      await Deno.writeTextFile(join(occupied, 'sentinel'), 'preserve');

      const occupiedResult = await Create.execute({
        ...context.data,
        name: 'occupied',
        root: occupied,
      });

      assertEquals(occupiedResult.success, false);
      assertEquals(await Deno.readTextFile(join(occupied, 'sentinel')), 'preserve');
      const before = await Deno.readTextFile(join(root, 'state', 'registry.json'));

      const invalid = await Create.execute({
        ...context.data,
        name: '../escape',
        root: join(root, 'escape'),
      });

      assertEquals(invalid, { success: false, errors: ['workspace_name_invalid'] });
      assertEquals(await Deno.readTextFile(join(root, 'state', 'registry.json')), before);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
