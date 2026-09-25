import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { createProcessRunner } from '@/infrastructure/process.ts';
import { createState } from '@/infrastructure/state.ts';
import { loadProject } from '@/projects/load.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { provisionalWorkspace } from '@/workspaces/provisional.ts';

Deno.test('a checked-out marker symlink cannot write outside the workspace', async () => {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const root = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
  const primary = join(root, 'primary');
  const outside = join(root, 'outside');

  async function git(args: string[]) {
    const result = await new Deno.Command('git', { args, cwd: primary }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
  }

  try {
    await Deno.mkdir(primary);
    await Deno.mkdir(outside);
    await Deno.writeTextFile(
      join(primary, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: symlink-fixture }',
        'compose: { files: [compose.yaml] }',
        'repositories: { app: { path: ., baseRef: main } }',
        'defaults: { services: [web] }',
      ].join('\n'),
    );

    await Deno.writeTextFile(
      join(primary, 'compose.yaml'),
      'services:\n  web:\n    image: nginx\n',
    );

    await git(['init', '--initial-branch=main']);
    await git(['add', '.']);
    await git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'fixture',
    ]);

    await git(['checkout', '-b', 'with-link']);

    const linked = await new Deno.Command('/bin/ln', {
      args: ['-s', outside, join(primary, '.ace')],
    }).output();

    assert(linked.success);
    await git(['add', '.ace']);
    await git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'symlink fixture',
    ]);

    await git(['checkout', 'main']);

    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);

    const installation = {
      id: crypto.randomUUID(),
      projectId: 'symlink-fixture',
      primaryRoot: primary,
      primaryManifest: join(primary, 'ace.yaml'),
      registeredAt: new Date().toISOString(),
    };

    const workspace = {
      ...provisionalWorkspace(installation, project.data),
      name: 'feature',
      root: join(root, 'feature'),
    };

    const source = createSourceMaterializer({
      state: createState(join(root, 'state')),
      trace: {
        invocationId: crypto.randomUUID(),
        projectId: null,
        workspaceId: null,
        report: {},
        emit: () => {},
      },
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    });

    const result = await source.materialize({
      project: project.data,
      workspace,
      repositories: ['app'],
      branches: { app: 'with-link' },
    });

    assertEquals(result.success, false);
    assertEquals(result.errors, ['source_path_invalid']);
    assert('retained' in result);
    assertEquals(
      result.retained?.resources.map(({ id }) => id),
      [workspace.root],
    );

    await assertRejects(() => Deno.stat(join(outside, 'workspace.json')), Deno.errors.NotFound);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
