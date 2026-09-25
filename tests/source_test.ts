import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createProcessRunner } from '@/infrastructure/process.ts';
import { createState } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createGit } from '@/infrastructure/git.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

async function git(cwd: string, args: string[]): Promise<void> {
  const status = await new Deno.Command('git', { args, cwd }).output();

  if (!status.success) {
    throw new Error(new TextDecoder().decode(status.stderr));
  }
}

function workspace(root: string): Workspace {
  return {
    id: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    name: 'feature',
    root,
    composeProject: 'fixture',
    selectedServices: ['web'],
    profiles: [],
    repositories: {},
    definitionHash: 'fixture',
    state: 'creating',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };
}

function trace(): Trace {
  return {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };
}

Deno.test(
  'materializes an isolated Git worktree, declared file, and workspace marker',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });
    const root = await Deno.makeTempDir({ dir: testRoot });
    const primary = join(root, 'primary');
    const sharedExcludes = join(root, 'shared-excludes');
    const state = createState(join(root, 'state'));

    try {
      await Deno.mkdir(primary);
      await Deno.writeTextFile(
        join(primary, 'compose.yaml'),
        'services:\n  web:\n    image: nginx\n',
      );

      await Deno.writeTextFile(join(primary, '.env.example'), 'VALUE=fixture\n');
      await Deno.writeTextFile(
        join(primary, 'ace.yaml'),
        [
          'schemaVersion: 1',
          'project: { id: source-fixture }',
          'compose: { files: [compose.yaml] }',
          'repositories:',
          '  app:',
          '    path: .',
          '    baseRef: main',
          '    environmentFiles: [{ source: .env.example, destination: ".env[prod]" }]',
          'defaults: { services: [web] }',
        ].join('\n'),
      );

      await git(primary, ['init', '--initial-branch=main']);
      await git(primary, ['config', 'user.email', 'fixture@example.test']);
      await git(primary, ['config', 'user.name', 'Fixture']);
      await git(primary, ['add', '.']);
      await git(primary, ['commit', '-m', 'fixture']);
      await Deno.writeTextFile(sharedExcludes, 'user-visible.txt\n');
      await git(primary, ['config', 'core.excludesFile', sharedExcludes]);

      const project = await loadProject(join(primary, 'ace.yaml'));
      assert(project.success, project.success ? '' : project.errors.join(','));
      const feature = workspace(join(root, 'feature'));

      const result = await createSourceMaterializer({
        state,
        trace: trace(),
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      }).materialize({
        project: project.data,
        workspace: feature,
        repositories: ['app'],
        branches: { app: 'feature' },
      });

      assert(result.success);
      assertEquals(await Deno.readTextFile(join(root, 'feature', '.env[prod]')), 'VALUE=fixture\n');

      assertEquals(result.data.project.manifestPath, join(root, 'feature', 'ace.yaml'));
      assertEquals(
        result.data.resources.map((resource) => resource.kind),
        ['worktree', 'file', 'file', 'file'],
      );

      assertEquals(
        JSON.parse(await Deno.readTextFile(join(root, 'feature', '.ace', 'workspace.json')))
          .workspaceId,
        feature.id,
      );

      const ignored = await new Deno.Command('git', {
        args: ['-C', join(root, 'feature'), 'check-ignore', '-q', '.ace/workspace.json'],
      }).output();

      assert(ignored.success);

      const exactEnvironment = await new Deno.Command('git', {
        args: ['-C', join(root, 'feature'), 'check-ignore', '-q', '.env[prod]'],
      }).output();

      assert(exactEnvironment.success);
      await Deno.writeTextFile(join(root, 'feature', '.envp'), 'user file\n');

      const unrelatedEnvironment = await new Deno.Command('git', {
        args: ['-C', join(root, 'feature'), 'check-ignore', '-q', '.envp'],
      }).output();

      assertEquals(unrelatedEnvironment.success, false);
      await Deno.writeTextFile(join(root, 'feature', 'user-visible.txt'), 'user file\n');

      const userExcluded = await new Deno.Command('git', {
        args: ['-C', join(root, 'feature'), 'check-ignore', '-q', 'user-visible.txt'],
      }).output();

      assert(userExcluded.success);
      assertEquals(await Deno.readTextFile(sharedExcludes), 'user-visible.txt\n');

      await Deno.mkdir(join(primary, '.ace'));
      await Deno.writeTextFile(join(primary, '.ace', 'workspace.json'), 'user sentinel\n');

      const primaryIgnored = await new Deno.Command('git', {
        args: ['-C', primary, 'check-ignore', '-q', '.ace/workspace.json'],
      }).output();

      assertEquals(primaryIgnored.success, false);
      await Deno.writeTextFile(join(root, 'feature', '.env[prod]'), 'VALUE=sentinel\n');

      const expanded = await createSourceMaterializer({
        state,
        trace: trace(),
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      }).materialize({
        project: project.data,
        workspace: { ...feature, repositories: result.data.repositories },
        repositories: ['app'],
        branches: { app: 'different-branch' },
      });

      assert(expanded.success);
      assertEquals(expanded.data.repositories.app.branch, 'feature');
      assertEquals(
        await Deno.readTextFile(join(root, 'feature', '.env[prod]')),
        'VALUE=sentinel\n',
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('copies only image-only definitions into a directory workspace', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');
  const state = createState(join(root, 'state'));

  try {
    await Deno.mkdir(primary);
    await Deno.writeTextFile(
      join(primary, 'compose.yaml'),
      'services:\n  web:\n    image: nginx\n',
    );

    await Deno.writeTextFile(join(primary, 'private.txt'), 'do not copy');
    await Deno.writeTextFile(
      join(primary, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: image-only }',
        'compose: { files: [compose.yaml] }',
        'defaults: { services: [web] }',
        'workspaces: { mode: directory }',
      ].join('\n'),
    );

    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);
    const feature = workspace(join(root, 'feature'));

    const result = await createSourceMaterializer({
      state,
      trace: trace(),
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({ project: project.data, workspace: feature, repositories: [], branches: {} });

    assert(result.success);
    assertEquals(
      await Deno.readTextFile(join(root, 'feature', 'compose.yaml')),
      'services:\n  web:\n    image: nginx\n',
    );

    await assertRejects(() => Deno.stat(join(root, 'feature', 'private.txt')));

    const expanded = await createSourceMaterializer({
      state,
      trace: trace(),
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: { ...feature, resources: result.data.resources },
      repositories: [],
      branches: {},
    });

    assert(expanded.success);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('existing local branch creates a worktree without a configured base', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');

  try {
    await Deno.mkdir(primary);
    await Deno.writeTextFile(join(primary, 'file.txt'), 'fixture\n');
    await git(primary, ['init', '--initial-branch=main']);
    await git(primary, ['config', 'user.email', 'fixture@example.test']);
    await git(primary, ['config', 'user.name', 'Fixture']);
    await git(primary, ['add', '.']);
    await git(primary, ['commit', '-m', 'fixture']);
    await git(primary, ['branch', 'feature']);

    const added = await createGit({
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).worktree({
      primaryPath: primary,
      workspacePath: join(root, 'feature'),
      branch: 'feature',
      baseRef: '',
    });

    assert(added.success);
    assertEquals(added.data.branch, 'feature');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('moves a worktree-level user exclusion file into Ace-owned Git exclusions', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');
  const feature = join(root, 'feature');
  const sharedExcludes = join(root, 'shared-excludes');

  try {
    await Deno.mkdir(primary);
    await Deno.writeTextFile(join(primary, 'file.txt'), 'fixture\n');
    await git(primary, ['init', '--initial-branch=main']);
    await git(primary, ['config', 'user.email', 'fixture@example.test']);
    await git(primary, ['config', 'user.name', 'Fixture']);
    await git(primary, ['add', '.']);
    await git(primary, ['commit', '-m', 'fixture']);
    await git(primary, ['config', 'extensions.worktreeConfig', 'true']);
    await git(primary, ['worktree', 'add', '-b', 'feature', feature]);

    await Deno.writeTextFile(sharedExcludes, 'user-visible.txt\n');
    await git(feature, ['config', '--worktree', 'core.excludesFile', sharedExcludes]);

    const adapter = createGit({
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    });

    const first = await adapter.exclude(feature, '.env[prod]');
    const second = await adapter.exclude(feature, '.env[prod]');

    assert(first.success);
    assert(second.success);
    assertEquals(await Deno.readTextFile(sharedExcludes), 'user-visible.txt\n');

    const gitDirectory = await new Deno.Command('git', {
      args: ['-C', feature, 'rev-parse', '--absolute-git-dir'],
    }).output();

    const configuredExcludes = await new Deno.Command('git', {
      args: ['-C', feature, 'config', '--worktree', '--get', 'core.excludesFile'],
    }).output();

    assert(gitDirectory.success);
    assert(configuredExcludes.success);
    const excludePath = join(new TextDecoder().decode(gitDirectory.stdout).trim(), 'ace-exclude');
    assertEquals(new TextDecoder().decode(configuredExcludes.stdout).trim(), excludePath);
    assertEquals(await Deno.readTextFile(excludePath), 'user-visible.txt\n/.env\\[prod\\]\n');

    await Deno.writeTextFile(join(feature, 'user-visible.txt'), 'user file\n');
    await Deno.writeTextFile(join(feature, '.env[prod]'), 'environment\n');
    await Deno.writeTextFile(join(feature, '.envp'), 'user file\n');

    const userExcluded = await new Deno.Command('git', {
      args: ['-C', feature, 'check-ignore', '-q', 'user-visible.txt'],
    }).output();

    const exactEnvironment = await new Deno.Command('git', {
      args: ['-C', feature, 'check-ignore', '-q', '.env[prod]'],
    }).output();

    const unrelatedEnvironment = await new Deno.Command('git', {
      args: ['-C', feature, 'check-ignore', '-q', '.envp'],
    }).output();

    assert(userExcluded.success);
    assert(exactEnvironment.success);
    assertEquals(unrelatedEnvironment.success, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('default records primary repositories without creating a marker', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');
  const state = createState(join(root, 'state'));

  try {
    await Deno.mkdir(primary);
    await Deno.writeTextFile(
      join(primary, 'compose.yaml'),
      'services:\n  web:\n    image: nginx\n',
    );

    await Deno.writeTextFile(
      join(primary, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: default-source }',
        'compose: { files: [compose.yaml] }',
        'repositories: { app: { path: . } }',
        'defaults: { services: [web] }',
      ].join('\n'),
    );

    await git(primary, ['init', '--initial-branch=main']);
    await git(primary, ['config', 'user.email', 'fixture@example.test']);
    await git(primary, ['config', 'user.name', 'Fixture']);
    await git(primary, ['add', '.']);
    await git(primary, ['commit', '-m', 'fixture']);

    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);
    const defaultWorkspace = { ...workspace(primary), name: 'default' };

    const result = await createSourceMaterializer({
      state,
      trace: trace(),
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: defaultWorkspace,
      repositories: ['app'],
      branches: {},
    });

    assert(result.success);
    assertEquals(result.data.repositories.app.workspacePath, primary);
    await assertRejects(() => Deno.stat(join(primary, '.ace', 'workspace.json')));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('maps a multi-repository definition into its selected workspace', async () => {
  const testRoot = '/private/tmp/ace-tests';
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');
  const backend = join(primary, 'backend');
  const definition = join(primary, 'definition');
  const state = createState(join(root, 'state'));

  try {
    await Deno.mkdir(backend, { recursive: true });
    await Deno.mkdir(definition, { recursive: true });
    await Deno.writeTextFile(join(backend, 'server.ts'), 'export {}\n');
    await Deno.writeTextFile(
      join(definition, 'compose.yaml'),
      'services:\n  web:\n    image: nginx\n',
    );

    await Deno.writeTextFile(
      join(definition, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: multi-repository }',
        'compose: { files: [compose.yaml], projectDirectory: .., definitionRepository: definition }',
        'repositories:',
        '  backend: { path: backend, baseRef: main }',
        '  definition: { path: definition, baseRef: main }',
        'defaults: { services: [web] }',
      ].join('\n'),
    );

    for (const repository of [backend, definition]) {
      await git(repository, ['init', '--initial-branch=main']);
      await git(repository, ['config', 'user.email', 'fixture@example.test']);
      await git(repository, ['config', 'user.name', 'Fixture']);
      await git(repository, ['add', '.']);
      await git(repository, ['commit', '-m', 'fixture']);
    }

    const project = await loadProject(join(definition, 'ace.yaml'));
    assert(project.success);

    const result = await createSourceMaterializer({
      state,
      trace: trace(),
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: workspace(join(root, 'feature')),
      repositories: ['backend'],
      branches: { backend: 'feature', definition: 'feature' },
    });

    assert(result.success);
    assertEquals(Object.keys(result.data.repositories), ['backend', 'definition']);
    assertEquals(result.data.project.manifestPath, join(root, 'feature', 'definition', 'ace.yaml'));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
