import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { resolveContext } from '@/projects/resolve.ts';
import type { Trace } from '@/infrastructure/trace.ts';

function trace(): Trace {
  return {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };
}

async function writeManifest(root: string, id: string, projectDirectory = '.'): Promise<string> {
  const manifestPath = join(root, 'ace.yaml');

  await Deno.mkdir(root, { recursive: true });
  await Deno.writeTextFile(join(root, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(
    manifestPath,
    [
      'schemaVersion: 1',
      `project: { id: ${id} }`,
      `compose: { files: [compose.yaml], projectDirectory: ${projectDirectory} }`,
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  return manifestPath;
}

async function seedWorkspace({
  state,
  installationId,
  name,
  root,
}: {
  state: ReturnType<typeof createState>;
  installationId: string;
  name: string;
  root: string;
}): Promise<string> {
  const id = crypto.randomUUID();

  const updated = await state.update(crypto.randomUUID(), (registry) => {
    Object.assign(registry.workspaces, {
      [id]: {
        id,
        installationId,
        name,
        root,
        composeProject: `project-${id.slice(0, 8)}`,
        selectedServices: ['web'],
        profiles: [],
        repositories: {},
        definitionHash: 'fixture',
        state: 'ready',
        resources: [],
        activeOperationId: null,
        lastOperationId: null,
      },
    });

    return succeed(id);
  });

  if (!updated.success) {
    throw new Error('workspace seed failed');
  }

  return id;
}

Deno.test('a shared logical project ID is resolved by cwd, never globally', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const state = createState(join(root, 'state'));

  try {
    const first = await writeManifest(join(root, 'first'), 'shared-project');
    const second = await writeManifest(join(root, 'second'), 'shared-project');
    const Register = createRegister({ state, trace: trace() });
    const firstRegistration = await Register.execute({ manifestPath: first });
    const secondRegistration = await Register.execute({ manifestPath: second });

    if (!firstRegistration.success || !secondRegistration.success) {
      throw new Error('registration failed');
    }

    assertEquals(await resolveContext({ state, cwd: root }), {
      success: false,
      errors: ['project_required'],
    });

    const fromFirst = await resolveContext({ state, cwd: join(root, 'first') });
    const fromSecond = await resolveContext({ state, cwd: join(root, 'second') });

    assert(fromFirst.success && fromSecond.success, 'both repositories resolve from their cwd');
    assertEquals(fromFirst.data.installation.id, firstRegistration.data.installationId);
    assertEquals(fromSecond.data.installation.id, secondRegistration.data.installationId);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'cwd and registry win over stale workspace markers; a workspace flag must exist',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });
    const root = await Deno.makeTempDir({ dir: testRoot });
    const state = createState(join(root, 'state'));

    try {
      const first = await writeManifest(join(root, 'first'), 'first-project');
      const secondRoot = join(root, 'second');
      const second = await writeManifest(secondRoot, 'second-project');
      const Register = createRegister({ state, trace: trace() });
      const firstRegistration = await Register.execute({ manifestPath: first });
      const secondRegistration = await Register.execute({ manifestPath: second });

      if (!firstRegistration.success || !secondRegistration.success) {
        throw new Error('registration failed');
      }

      const workspaceRoot = join(secondRoot, 'feature');
      const workspaceId = crypto.randomUUID();
      await Deno.mkdir(join(workspaceRoot, '.ace'), { recursive: true });
      await Deno.writeTextFile(
        join(workspaceRoot, '.ace', 'workspace.json'),
        JSON.stringify({
          schemaVersion: 1,
          installationId: firstRegistration.data.installationId,
          workspaceId,
        }),
      );

      const discovered = await resolveContext({ state, cwd: workspaceRoot });
      assertEquals(discovered.success, true);

      if (discovered.success) {
        assertEquals(discovered.data.installation.id, secondRegistration.data.installationId);
      }

      assertEquals(
        await resolveContext({
          state,
          cwd: workspaceRoot,
          workspaceSelection: 'missing',
          environment: {},
        }),
        { success: false, errors: ['workspace_not_found'] },
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'registered workspace containment loads its mapped definition without a marker',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });
    const root = await Deno.makeTempDir({ dir: testRoot });
    const state = createState(join(root, 'state'));

    try {
      const primaryRoot = join(root, 'application');
      const primaryDefinition = join(primaryRoot, 'definition');
      const featureRoot = join(root, 'feature');
      const featureDefinition = join(featureRoot, 'definition');
      const primaryManifest = await writeManifest(primaryDefinition, 'mapped-project', '..');
      const featureManifest = await writeManifest(featureDefinition, 'mapped-project', '..');
      const Register = createRegister({ state, trace: trace() });
      const registered = await Register.execute({ manifestPath: primaryManifest });

      if (!registered.success) {
        throw new Error('registration failed');
      }

      const seededWorkspaceId = await seedWorkspace({
        state,
        installationId: registered.data.installationId,
        name: 'feature',
        root: featureRoot,
      });

      const nested = join(featureDefinition, 'nested');
      await Deno.mkdir(nested);

      const resolved = await resolveContext({ state, cwd: nested });
      assertEquals(resolved.success, true);

      if (resolved.success) {
        assertEquals(resolved.data.installation.id, registered.data.installationId);
        assertEquals(resolved.data.workspace?.id, seededWorkspaceId);
        assertEquals(resolved.data.workspace?.root, featureRoot);
        assertEquals(resolved.data.project.manifestPath, featureManifest);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('explicit default remains nullable before default workspace provisioning', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const state = createState(join(root, 'state'));

  try {
    const primary = join(root, 'primary');
    const manifestPath = await writeManifest(primary, 'default-project');
    const Register = createRegister({ state, trace: trace() });
    const registered = await Register.execute({ manifestPath });

    if (!registered.success) {
      throw new Error('registration failed');
    }

    const resolved = await resolveContext({
      state,
      cwd: primary,
      workspaceSelection: 'default',
    });

    assertEquals(resolved.success, true);

    if (resolved.success) {
      assertEquals(resolved.data.workspace, null);
      assertEquals(resolved.data.project.manifestPath, manifestPath);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('provisioned default retains the exact primary manifest', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const state = createState(join(root, 'state'));

  try {
    const primary = join(root, 'primary');
    const defaultRoot = join(root, 'default');
    const manifestPath = await writeManifest(primary, 'default-project');
    await writeManifest(defaultRoot, 'default-project');
    const Register = createRegister({ state, trace: trace() });
    const registered = await Register.execute({ manifestPath });

    if (!registered.success) {
      throw new Error('registration failed');
    }

    const defaultWorkspaceId = await seedWorkspace({
      state,
      installationId: registered.data.installationId,
      name: 'default',
      root: defaultRoot,
    });

    const resolved = await resolveContext({ state, cwd: defaultRoot });
    assertEquals(resolved.success, true);

    if (resolved.success) {
      assertEquals(resolved.data.workspace?.id, defaultWorkspaceId);
      assertEquals(resolved.data.project.manifestPath, manifestPath);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
