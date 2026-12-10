import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { FetchCheckout } from '@/workspaces/operations/fetchCheckout.ts';
import { FetchFolder } from '@/workspaces/operations/fetchFolder.ts';
import { FetchIsMarkedWorkspace } from '@/workspaces/operations/fetchIsMarkedWorkspace.ts';
import { FetchMarker } from '@/workspaces/operations/fetchMarker.ts';
import { FetchRoot } from '@/workspaces/operations/fetchRoot.ts';
import { FetchSuggestedRoot } from '@/workspaces/operations/fetchSuggestedRoot.ts';
import { ListNamed } from '@/workspaces/operations/listNamed.ts';
import { ListOtherCheckouts } from '@/workspaces/operations/listOtherCheckouts.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { withProject } from './fakes.ts';

// The project `shop` of `withProject` is in no Git repository: its workspaces are folders next to
// it, in `shop-workspaces`, and `feature` is the one its marker names.

Deno.test('Workspaces.ListNamed gives the named workspaces and rejects an unreadable folder', () =>
  withProject(async ({ primary, workspaces }) => {
    const { manifest } = await Select.execute({ directory: primary });
    const { trace, events } = tracing();

    await Deno.mkdir(join(workspaces, 'loose'));

    assertEquals(
      await runWithTrace(trace, () => ListNamed.execute({ manifest, projectRoot: primary })),
      ['feature'],
    );

    assertEquals(
      [events[0], events.at(-1)],
      ['Workspaces.ListNamed started', 'Workspaces.ListNamed completed'],
    );

    if ((await Deno.stat(workspaces)).uid) {
      await Deno.chmod(workspaces, 0o000);

      const unreadable = await assertRejects(
        () => ListNamed.execute({ manifest, projectRoot: primary }),
        Rejection,
      );

      assertEquals(unreadable.errors, [{ id: 'permission_required' }]);
      await Deno.chmod(workspaces, 0o755);
    }

    await Deno.remove(workspaces, { recursive: true });
    await Deno.writeTextFile(workspaces, '');

    const invalid = await assertRejects(
      () => ListNamed.execute({ manifest, projectRoot: primary }),
      Rejection,
    );

    assertEquals(invalid.errors, [{ id: 'workspace_marker_invalid' }]);
  }),
);

Deno.test('Workspaces.FetchRoot, FetchCheckout and FetchFolder place a named workspace', () =>
  withProject(async ({ primary, workspaces, feature }) => {
    const { manifest } = await Select.execute({ directory: primary });

    assertEquals(await FetchRoot.execute({ manifest, projectRoot: primary }), workspaces);

    assertEquals(await FetchCheckout.execute({ manifest, projectRoot: primary }), {
      manifest,
      projectPath: '',
    });

    assertEquals(
      await FetchFolder.execute({ root: workspaces, name: 'feature', projectPath: '' }),
      feature,
    );

    // Below the top of a repository, only a worktree has its project's folder below its own.
    assertEquals(
      await FetchFolder.execute({ root: workspaces, name: 'feature', projectPath: 'app' }),
      feature,
    );

    await Deno.writeTextFile(join(feature, '.git'), 'gitdir: /elsewhere\n');

    assertEquals(
      await FetchFolder.execute({ root: workspaces, name: 'feature', projectPath: 'app' }),
      join(feature, 'app'),
    );
  }),
);

Deno.test('Workspaces.ListOtherCheckouts and FetchSuggestedRoot see a folder of its own', () =>
  withProject(async ({ root, primary, workspaces }) => {
    const { manifest } = await Select.execute({ directory: primary });

    assertEquals(await ListOtherCheckouts.execute({ manifest, projectRoot: primary }), {
      root: workspaces,
      shared: false,
      checkouts: [],
      workspaces: new Map<string, string>(),
      stacks: new Set<string>(),
      recorded: new Set<string>(),
    });

    // The folder next to the checkout is the shared one, so the suggestion is another.
    assertEquals(
      await FetchSuggestedRoot.execute({ manifest, projectRoot: primary, shared: workspaces }),
      '../shop-own-workspaces',
    );

    assertEquals(
      await FetchSuggestedRoot.execute({
        manifest,
        projectRoot: primary,
        shared: join(root, 'elsewhere'),
      }),
      '../shop-workspaces',
    );
  }),
);

Deno.test('Workspaces.FetchMarker reads a marker, none, or rejects one it cannot use', () =>
  withProject(async ({ primary, feature }) => {
    assertEquals(await FetchMarker.execute({ folder: feature }), {
      schemaVersion: 1,
      project: 'shop',
      workspace: 'feature',
      primaryRoot: primary,
    });

    assertEquals(await FetchMarker.execute({ folder: primary }), null);

    await Deno.writeTextFile(join(feature, '.ace', 'workspace.json'), '{"schemaVersion": 2}');

    const invalid = await assertRejects(() => FetchMarker.execute({ folder: feature }), Rejection);

    assertEquals(invalid.errors, [{ id: 'workspace_marker_invalid' }]);
  }),
);

Deno.test('Workspaces.FetchIsMarkedWorkspace holds only for the project, name and checkout', () =>
  withProject(async ({ root, primary, feature }) => {
    const place = { project: 'shop', projectRoot: primary, workspaceRoot: feature };

    assertEquals(await FetchIsMarkedWorkspace.execute(place), true);
    assertEquals(await FetchIsMarkedWorkspace.execute({ ...place, project: 'other' }), false);

    assertEquals(
      await FetchIsMarkedWorkspace.execute({ ...place, projectRoot: join(root, 'clone') }),
      false,
    );

    assertEquals(await FetchIsMarkedWorkspace.execute({ ...place, workspaceRoot: primary }), false);
  }),
);
