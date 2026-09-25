import { assertEquals, assertMatch } from '@std/assert';
import { join } from '@std/path';
import { createState } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { resolveContext } from '@/projects/resolve.ts';

Deno.test('registration and resolution compose without implicit mutations', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const state = createState(join(root, 'state'));
  const events: Record<string, unknown>[] = [];

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: (event) => {
      events.push(event);
    },
  };

  try {
    const primary = join(root, 'primary');
    await Deno.mkdir(primary);
    await Deno.writeTextFile(
      join(primary, 'compose.yaml'),
      'services:\n  web:\n    image: nginx\n',
    );

    await Deno.writeTextFile(
      join(primary, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: contract-fixture }',
        'compose: { files: [compose.yaml] }',
        'defaults: { services: [web] }',
      ].join('\n'),
    );

    const Register = createRegister({ state, trace });
    const registered = await Register.execute({ manifestPath: join(primary, 'ace.yaml') });
    assertEquals(registered.success, true);

    if (!registered.success) {
      return;
    }

    assertMatch(registered.data.installationId, /^[0-9a-f-]{36}$/);
    assertEquals(registered.data.projectId, 'contract-fixture');
    assertEquals(registered.data.manifestPath, join(primary, 'ace.yaml'));

    const repeated = await Register.execute({ manifestPath: join(primary, '.', 'ace.yaml') });
    assertEquals(repeated, registered);

    const before = await Deno.readTextFile(join(root, 'state', 'registry.json'));
    const resolved = await resolveContext({ state, cwd: primary, environment: {} });
    assertEquals(resolved.success, true);

    if (resolved.success) {
      assertEquals(resolved.data.installation.id, registered.data.installationId);
      assertEquals(resolved.data.project.manifest.project.id, 'contract-fixture');
      assertEquals(resolved.data.workspace, null);
    }

    const unknown = await resolveContext({
      state,
      cwd: primary,
      projectSelection: 'missing-project',
      environment: { ACE_PROJECT: registered.data.installationId },
    });

    assertEquals(unknown, { success: false, errors: ['project_not_found'] });

    const missingWorkspace = await resolveContext({
      state,
      cwd: primary,
      workspaceSelection: 'missing-workspace',
      environment: {},
    });

    assertEquals(missingWorkspace, { success: false, errors: ['workspace_not_found'] });
    assertEquals(await Deno.readTextFile(join(root, 'state', 'registry.json')), before);
    assertEquals(
      events.map((event) => event.event),
      ['started', 'completed', 'started', 'completed'],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
