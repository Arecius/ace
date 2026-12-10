import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { createGit } from '@/git/git.ts';
import { runWithTrace } from '@/core/trace.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { Create } from '@/workspaces/operations/create.ts';
import { fakeRunner, withProject } from '@/workspaces/tests/fakes.ts';

function creating() {
  const { trace, events } = tracing();
  const { runner, requests } = fakeRunner();
  const git = createGit({ runner, signal: new AbortController().signal });

  return { deps: { git }, trace, events, requests };
}

Deno.test(
  'Workspaces.Create makes a workspace that does not exist and leaves an existing one',
  () =>
    withProject(async ({ primary, workspaces, feature }) => {
      const { trace, events, requests, deps } = creating();
      const fresh = join(workspaces, 'fresh');

      assertEquals(
        await runWithTrace(trace, () =>
          Create.execute({ ...deps, ...{ directory: primary, name: 'fresh', branches: {} } }),
        ),
        {
          name: 'fresh',
          workspaceRoot: fresh,
          created: true,
        },
      );

      assertEquals(JSON.parse(await Deno.readTextFile(join(fresh, '.ace', 'workspace.json'))), {
        schemaVersion: 1,
        project: 'shop',
        workspace: 'fresh',
        primaryRoot: primary,
      });

      assertEquals(events, [
        'Workspaces.Create started',
        'Workspaces.Select started',
        'Workspaces.Resolve started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.Load started',
        'Projects.Load completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Workspaces.Resolve completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Workspaces.Select rejected',
        'Workspaces.Select started',
        'Workspaces.Resolve started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.Load started',
        'Projects.Load completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Workspaces.Resolve completed',
        'Workspaces.Select completed',
        'Workspaces.Ensure started',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.FetchComposeEnvironmentFiles started',
        'Projects.FetchComposeEnvironmentFiles completed',
        'Workspaces.Ensure completed',
        'Workspaces.Create completed',
      ]);

      // The workspace that was not found is not a refusal of this call: nothing of it is kept.
      assertEquals(trace.report, {});
      assertEquals(requests, []);

      const marker = await Deno.readTextFile(join(feature, '.ace', 'workspace.json'));

      assertEquals(
        await runWithTrace(trace, () =>
          Create.execute({ ...deps, ...{ directory: primary, name: 'feature', branches: {} } }),
        ),
        {
          name: 'feature',
          workspaceRoot: feature,
          created: false,
        },
      );

      assertEquals(await Deno.readTextFile(join(feature, '.ace', 'workspace.json')), marker);
      assertEquals(events.slice(-2), [
        'Workspaces.Select completed',
        'Workspaces.Create completed',
      ]);

      assertEquals(events.filter((event) => event.startsWith('Workspaces.Ensure')).length, 2);
    }),
);

Deno.test(
  'Workspaces.Create rejects the name default before it looks for the project',
  async () => {
    const { events, deps, trace } = creating();

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Create.execute({
            ...deps,
            ...{ directory: '/nowhere/at/all', name: 'default', branches: {} },
          }),
        ),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'workspace_default_protected' }]);
    assertEquals(rejection.fields, {});
    assertEquals(events, ['Workspaces.Create started', 'Workspaces.Create rejected']);
  },
);

Deno.test('Workspaces.Create passes on the rejections of the selection and of Ensure', () =>
  withProject(async ({ root, primary, workspaces }) => {
    const { deps, trace } = creating();

    const outside = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Create.execute({ ...deps, ...{ directory: root, name: 'fresh', branches: {} } }),
        ),
      Rejection,
    );

    assertEquals(outside.errors, [{ id: 'project_required' }]);

    const unknown = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Create.execute({
            ...deps,
            ...{ directory: primary, name: 'fresh', branches: { ghost: 'main' } },
          }),
        ),
      Rejection,
    );

    assertEquals(unknown.errors, [{ id: 'repository_unknown' }]);
    assertEquals(
      [...Deno.readDirSync(workspaces)].map(({ name }) => name),
      ['feature'],
    );
  }),
);

Deno.test('Workspaces.Create rejects a branch for a workspace that already exists', () =>
  withProject(async ({ primary, feature }) => {
    const { deps, trace } = creating();
    const marker = await Deno.readTextFile(join(feature, '.ace', 'workspace.json'));

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Create.execute({
            ...deps,
            ...{ directory: primary, name: 'feature', branches: { web: 'topic' } },
          }),
        ),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'arguments_invalid' }]);

    assertEquals(rejection.fields, {
      arguments: {
        problem: '--branch only goes with workspace create when it creates that workspace.',
        usage: null,
      },
    });

    assertEquals(await Deno.readTextFile(join(feature, '.ace', 'workspace.json')), marker);
  }),
);
