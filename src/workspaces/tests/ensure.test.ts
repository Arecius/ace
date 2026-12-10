import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { createGit } from '@/git/git.ts';
import { ManifestSchema } from '@/projects/projects.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { Ensure } from '@/workspaces/operations/ensure.ts';
import { fakeRunner, markerOf, withProject } from '@/workspaces/tests/fakes.ts';

function manifestOf(extra: Record<string, unknown> = {}) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    // No Git repository behind it, so a project that declares none asks for folder workspaces.
    ...('repositories' in extra ? {} : { workspaces: { mode: 'directory' } }),
    ...extra,
  });
}

// Ensure over a project with no repository unless `manifest` declares one: Git is never needed.
function ensuring(primary: string, manifest: Record<string, unknown> = {}) {
  const { trace, events } = tracing();
  const { runner, requests } = fakeRunner();
  const git = createGit({ runner, signal: new AbortController().signal });
  const context = { manifest: manifestOf(manifest), projectRoot: primary };

  return {
    ensure: (name: string, branches: Record<string, string> = {}) =>
      runWithTrace(trace, () => Ensure.execute({ git, context, name, branches })),
    refusal: (name: string, branches: Record<string, string> = {}) =>
      assertRejects(
        () => runWithTrace(trace, () => Ensure.execute({ git, context, name, branches })),
        Rejection,
      ),
    events,
    requests,
  };
}

const words = (stderr: string) => ({ stderr, exitCode: null, truncated: false });

Deno.test(
  'Workspaces.Ensure makes the folder, copies the definition files and writes the marker',
  () =>
    withProject(async ({ primary, workspaces, feature }) => {
      await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services: {}\n');

      const { ensure, events, requests } = ensuring(primary);
      const fresh = join(workspaces, 'fresh');

      assertEquals(await ensure('fresh'), { workspaceRoot: fresh });
      assertEquals(await Deno.readTextFile(join(fresh, 'compose.yaml')), 'services: {}\n');
      assertEquals(await Deno.readTextFile(join(fresh, '.ace', '.gitignore')), '*\n');

      assertEquals(JSON.parse(await Deno.readTextFile(join(fresh, '.ace', 'workspace.json'))), {
        schemaVersion: 1,
        project: 'shop',
        workspace: 'fresh',
        primaryRoot: primary,
      });

      assertEquals(events, [
        'Workspaces.Ensure started',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchComposeEnvironmentFiles started',
        'Projects.FetchComposeEnvironmentFiles completed',
        'Workspaces.Ensure completed',
      ]);

      assertEquals(requests, []);

      // A workspace that is already this one's is left as it is.
      const marker = await Deno.readTextFile(join(feature, '.ace', 'workspace.json'));

      assertEquals(await ensure('feature'), { workspaceRoot: feature });
      assertEquals(await Deno.readTextFile(join(feature, '.ace', 'workspace.json')), marker);
    }),
);

Deno.test('Workspaces.Ensure rejects a bad name and an unknown repository together', () =>
  withProject(async ({ primary, workspaces }) => {
    const { refusal, events } = ensuring(primary);
    const rejection = await refusal('Not A Name', { ghost: 'main' });

    assertEquals(rejection.errors, [
      { id: 'workspace_name_invalid' },
      { id: 'repository_unknown' },
    ]);

    assertEquals(events, ['Workspaces.Ensure started', 'Workspaces.Ensure rejected']);
    assertEquals(
      [...Deno.readDirSync(workspaces)].map(({ name }) => name),
      ['feature'],
    );
  }),
);

Deno.test('Workspaces.Ensure rejects what it can know before the first change', () =>
  withProject(async ({ primary, workspaces }) => {
    const outside = ensuring(primary, { repositories: { api: { path: '../outside' } } });

    assertEquals((await outside.refusal('fresh')).errors, [{ id: 'repository_path_invalid' }]);

    const missing = await ensuring(primary, {
      repositories: {
        api: {
          path: 'api',
          environmentFiles: [{ source: '.env', destination: '.env', workspaceSource: 'primary' }],
        },
      },
    }).refusal('fresh');

    assertEquals(missing.errors, [{ id: 'source_path_invalid' }]);
    assertEquals(missing.details, words(`${join(primary, 'api', '.env')} does not exist`));

    const { refusal } = ensuring(primary);

    await Deno.writeTextFile(join(workspaces, 'taken'), '');
    assertEquals((await refusal('taken')).errors, [{ id: 'workspace_path_exists' }]);

    await Deno.mkdir(join(workspaces, 'used', 'notes'), { recursive: true });
    await Deno.writeTextFile(join(workspaces, 'used', 'todo.txt'), '');

    const used = await refusal('used');

    assertEquals(used.errors, [{ id: 'workspace_path_exists' }]);
    assertEquals(used.details, words('notes\ntodo.txt'));

    await Deno.mkdir(join(workspaces, 'theirs', '.ace'), { recursive: true });

    await Deno.writeTextFile(
      join(workspaces, 'theirs', '.ace', 'workspace.json'),
      markerOf('/elsewhere/shop', 'theirs'),
    );

    const theirs = await refusal('theirs');

    assertEquals(theirs.errors, [{ id: 'workspace_owned_elsewhere' }]);
    assertEquals(theirs.details, words('The workspace belongs to /elsewhere/shop'));

    assertEquals([...Deno.readDirSync(workspaces)].map(({ name }) => name).sort(), [
      'feature',
      'taken',
      'theirs',
      'used',
    ]);
  }),
);

Deno.test('Workspaces.Ensure answers a refusal of the system with a rejection', () =>
  withProject(async ({ root, primary, workspaces }) => {
    await Deno.chmod(workspaces, 0o555);
    assertEquals((await ensuring(primary).refusal('fresh')).errors, [
      { id: 'permission_required' },
    ]);

    // The folder the workspaces live in is a file: no path below it can be looked at.
    await Deno.writeTextFile(join(root, 'flat'), '');

    const failed = await ensuring(primary, { workspaces: { root: '../flat' } }).refusal('fresh');

    assertEquals(failed.errors, [{ id: 'workspace_creation_failed' }]);
    assertEquals(failed.details?.exitCode, null);
    assertEquals(failed.details?.stderr.startsWith('Not a directory'), true);
  }),
);
