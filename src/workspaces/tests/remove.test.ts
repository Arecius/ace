import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Inspection } from '@/docker/docker.ts';
import { createGit } from '@/git/git.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { shareLabels } from '@/stacks/lib/shareConfig.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { Remove } from '@/workspaces/operations/remove.ts';
import { fakeDocker, fakeRunner, markerOf, named, withProject } from '@/workspaces/tests/fakes.ts';

const disposable = ['resources: { volumes: { cache: { persistent: false } } }'];

const holding: Record<string, Inspection[]> = {
  container: [named('/shop-web-1')],
  network: [named('shop_default')],
  volume: [named('shop_cache', { 'com.docker.compose.volume': 'cache' })],
};

// Remove over a project with no repository (Git is never needed) whose stack holds `objects`.
function removing(
  directory: string,
  {
    objects = holding,
    answer,
  }: { objects?: Record<string, Inspection[]>; answer?: Parameters<typeof fakeDocker>[0] } = {},
) {
  const { trace, events } = tracing();

  const { docker, inspection, calls } = fakeDocker({
    listed: (kind) => objects[kind] ?? [],
    ...answer,
  });

  const { runner } = fakeRunner();

  const deps = {
    docker,
    inspection,
    runner,
    git: createGit({ runner, signal: new AbortController().signal }),
  };

  const input = {
    directory,
    name: 'feature',
    confirmed: true,
    deleteData: false,
    discardSource: false,
  };

  return {
    remove: (given: Partial<typeof input> = {}) =>
      runWithTrace(trace, () => Remove.execute({ ...deps, ...input, ...given })),
    refusal: (given: Partial<typeof input> = {}) =>
      assertRejects(
        () => runWithTrace(trace, () => Remove.execute({ ...deps, ...input, ...given })),
        Rejection,
      ),
    calls,
    events,
    report: trace.report,
  };
}

async function present(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(() => null)) !== null;
}

Deno.test('Workspaces.Remove removes the Docker objects, then the folder', () =>
  withProject(
    async ({ primary, feature }) => {
      const { remove, calls, events } = removing(primary);

      const stack = await FetchComposeName.execute({
        project: 'shop',
        workspace: 'feature',
        folder: feature,
      });

      const label = `com.docker.compose.project=${stack}`;

      assertEquals(await remove(), {
        name: 'feature',
        folder: feature,
        containers: ['shop-web-1'],
        networks: ['shop_default'],
        volumes: ['shop_cache'],
        worktrees: [],
        branchesLeft: [],
      });

      assertEquals(calls.slice(0, 6), [
        `list volume ${label}`,
        `list container ${label}`,
        `list network ${label}`,
        'rm --force shop-web-1',
        'network rm shop_default',
        'volume rm shop_cache',
      ]);

      // Last, the seed snapshots no workspace uses any more are looked for.
      assertEquals(calls.length, 7);
      assertEquals(calls[6].startsWith('volume ls --filter label='), true);
      assertEquals(await present(feature), false);
      assertEquals(events.at(0), 'Workspaces.Remove started');
      assertEquals(events.at(-1), 'Workspaces.Remove completed');
    },
    { manifest: disposable },
  ),
);

Deno.test('Workspaces.Remove says which seed snapshots Docker refused to delete', () =>
  withProject(
    async ({ primary }) => {
      const own = await FetchComposeName.execute({
        project: 'shop',
        workspace: 'default',
        folder: primary,
      });

      const base = `${own}_cache_seedbase`;

      const { remove } = removing(primary, {
        answer: {
          answer: ([command, subcommand, name]) => {
            if (command === 'volume' && subcommand === 'ls') {
              return { stdout: `${base}\tbase\t\t${own}\t\n` };
            }

            return name === base ? { exitCode: 1, stderr: 'volume is in use' } : undefined;
          },
        },
      });

      const removed = await remove();

      assertEquals(removed.volumes, ['shop_cache']);
      assertEquals(removed.volumesNotRemoved, [base]);
    },
    { manifest: disposable },
  ),
);

Deno.test('Workspaces.Remove rejects the default workspace and one that does not exist', () =>
  withProject(async ({ primary, feature }) => {
    const protectedOne = removing(primary);

    assertEquals((await protectedOne.refusal({ name: 'default' })).errors, [
      { id: 'workspace_default_protected' },
    ]);

    assertEquals(protectedOne.events, ['Workspaces.Remove started', 'Workspaces.Remove rejected']);

    const missing = removing(primary);

    assertEquals((await missing.refusal({ name: 'ghost' })).errors, [
      { id: 'workspace_not_found' },
    ]);

    assertEquals([...protectedOne.calls, ...missing.calls], []);
    assertEquals(await present(feature), true);
  }),
);

Deno.test('Workspaces.Remove rejects a workspace whose folder is the project itself', () =>
  withProject(
    async ({ primary }) => {
      await Deno.mkdir(join(primary, '.ace'));
      await Deno.writeTextFile(join(primary, '.ace', 'workspace.json'), markerOf(primary, 'shop'));

      const { refusal, calls } = removing(primary);

      assertEquals((await refusal({ name: 'shop' })).errors, [{ id: 'workspace_root_invalid' }]);
      assertEquals(calls, []);
      assertEquals(await present(join(primary, 'ace.yaml')), true);
    },
    { manifest: ['workspaces: { root: .. }'] },
  ),
);

Deno.test('Workspaces.Remove keeps data and unsaved files unless told to delete them', () =>
  withProject(async ({ primary, feature }) => {
    const data = { ...holding, volume: [named('shop_db', { 'com.docker.compose.volume': 'db' })] };
    const kept = removing(primary, { objects: data });

    assertEquals((await kept.refusal()).errors, [{ id: 'data_deletion_not_authorized' }]);
    assertEquals(kept.calls.length, 1);

    await Deno.writeTextFile(join(feature, 'notes.txt'), 'mine');

    const dirty = removing(primary, { objects: data });
    const unsaved = await dirty.refusal({ deleteData: true });

    assertEquals(unsaved.errors, [{ id: 'workspace_dirty' }]);
    assertEquals(unsaved.details, { stderr: 'notes.txt', exitCode: null, truncated: false });
    assertEquals(dirty.calls.length, 1);
    assertEquals(await Deno.readTextFile(join(feature, 'notes.txt')), 'mine');

    const discarded = await removing(primary, { objects: data }).remove({
      deleteData: true,
      discardSource: true,
    });

    assertEquals(discarded.volumes, ['shop_db']);
    assertEquals(await present(feature), false);
  }),
);

Deno.test('Workspaces.Remove stops at the object Docker refuses to remove', () =>
  withProject(
    async ({ primary, feature }) => {
      const { refusal, calls } = removing(primary, {
        answer: {
          answer: ([command]) =>
            command === 'network' ? { exitCode: 1, stderr: 'network in use' } : undefined,
        },
      });

      const rejection = await refusal();

      assertEquals(rejection.errors, [{ id: 'docker_remove_failed' }]);

      assertEquals(rejection.details, {
        stderr: 'network in use',
        exitCode: 1,
        truncated: false,
        tool: 'docker',
      });

      assertEquals(calls.slice(3), ['rm --force shop-web-1', 'network rm shop_default']);
      assertEquals(await present(feature), true);
    },
    { manifest: disposable },
  ),
);

Deno.test('Workspaces.Remove says what is left when the folder cannot be removed', () =>
  // The clean-up helper refuses a path with a comma in it before it deletes anything.
  withProject(
    async ({ primary, feature }) => {
      const rejection = await removing(primary, { objects: {} }).refusal();

      assertEquals(rejection.errors, [{ id: 'permission_denied' }]);
      assertEquals(rejection.fields, { cleanupComplete: false, cleanupRemaining: [feature] });
      assertEquals(rejection.details, { stderr: feature, exitCode: null, truncated: false });
      assertEquals(await present(feature), true);
    },
    { prefix: 'workspaces,' },
  ),
);

Deno.test('Workspaces.Remove rejects a removal nobody said yes to, before it reads anything', () =>
  withProject(async ({ primary, feature }) => {
    const { refusal, calls, events } = removing(primary);
    const rejection = await refusal({ confirmed: false });

    assertEquals(rejection.errors, [{ id: 'confirmation_required' }]);
    assertEquals(rejection.fields, {});
    assertEquals(events, ['Workspaces.Remove started', 'Workspaces.Remove rejected']);
    assertEquals(calls, []);
    assertEquals(await present(feature), true);

    // A workspace that does not exist is only found out after the yes, and `default` before it.
    assertEquals((await refusal({ name: 'ghost', confirmed: false })).errors, [
      { id: 'confirmation_required' },
    ]);

    assertEquals((await refusal({ name: 'default', confirmed: false })).errors, [
      { id: 'workspace_default_protected' },
    ]);
  }),
);

Deno.test('Workspaces.Remove takes a folder workspace with its copies, not with work in it', () =>
  withProject(async ({ primary, feature }) => {
    const compose = join(feature, 'compose.yaml');

    await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services: {}\n');
    await Deno.copyFile(join(primary, 'ace.yaml'), join(feature, 'ace.yaml'));
    await Deno.copyFile(join(primary, 'compose.yaml'), compose);
    await Deno.writeTextFile(join(feature, 'notes.txt'), 'mine');

    const added = await removing(primary, { objects: {} }).refusal();

    assertEquals(added.errors, [{ id: 'workspace_dirty' }]);
    assertEquals(added.details, { stderr: 'notes.txt', exitCode: null, truncated: false });

    await Deno.remove(join(feature, 'notes.txt'));
    await Deno.writeTextFile(compose, 'services: { mine: {} }\n');

    const changed = await removing(primary, { objects: {} }).refusal();

    assertEquals(changed.errors, [{ id: 'workspace_dirty' }]);
    assertEquals(changed.details, { stderr: 'compose.yaml', exitCode: null, truncated: false });
    assertEquals(await Deno.readTextFile(compose), 'services: { mine: {} }\n');

    await Deno.copyFile(join(primary, 'compose.yaml'), compose);

    assertEquals((await removing(primary, { objects: {} }).remove()).folder, feature);
    assertEquals(await present(feature), false);
  }),
);

Deno.test('Workspaces.Remove removes untouched copies after the project files changed', () =>
  withProject(async ({ primary, feature }) => {
    await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services: {}\n');

    // As Ace gives a workspace its definition files: links to the project's.
    for (const file of ['ace.yaml', 'compose.yaml']) {
      await Deno.symlink(`../../shop/${file}`, join(feature, file));
    }

    const manifest = await Deno.readTextFile(join(primary, 'ace.yaml'));

    await Deno.writeTextFile(join(primary, 'ace.yaml'), `${manifest}\n# changed later\n`);

    const removed = await removing(primary, { objects: {} }).remove();

    assertEquals(removed.folder, feature);
    assertEquals(await present(feature), false);
    assertEquals(await Deno.readTextFile(join(primary, 'compose.yaml')), 'services: {}\n');
  }),
);

Deno.test('Workspaces.Remove names the shares it takes down', () =>
  withProject(
    async ({ primary }) => {
      const tunnel = named('/shop-share-web', {
        'com.docker.compose.project': 'shop',
        ...shareLabels({
          composeProject: 'shop',
          endpoint: 'web',
          service: 'web',
          provider: 'cloudflare',
          target: 'http://web:80',
          hostHeader: null,
          hostname: null,
          auth: null,
          localUrl: 'http://127.0.0.1:8080/',
          path: '/',
        }),
      });

      const objects = { ...holding, container: [named('/shop-web-1'), tunnel] };
      const { remove, report } = removing(primary, { objects });

      await remove();

      assertEquals(report.sharesRemoved, [
        { endpoint: 'web', service: 'web', provider: 'cloudflare' },
      ]);
    },
    { manifest: disposable },
  ),
);
