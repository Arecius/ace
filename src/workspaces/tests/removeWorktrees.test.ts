import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { tracing } from '@/stacks/tests/fakes.ts';
import { dependencies } from '@/workspaces/tests/childOperationFakes.ts';
import { join } from '@std/path';
import { RemoveWorktrees } from '@/workspaces/operations/removeWorktrees.ts';
import { withProject } from '@/workspaces/tests/fakes.ts';

Deno.test(
  'RemoveWorktrees removes a clean folder and rejects foreign contents or an unsafe path',
  () =>
    withProject(async ({ feature }) => {
      const deps = dependencies();

      const input = {
        ...deps,
        workspaceRoot: feature,
        projectDirectory: join(feature, '..', '..', 'shop'),
        composeProject: 'shop',
        worktrees: [],
        copies: [],
        discardSource: false,
      };

      await Deno.writeTextFile(join(feature, 'foreign'), 'work');

      const dirty = await assertRejects(
        () => runWithTrace(tracing().trace, () => RemoveWorktrees.execute(input)),
        Rejection,
      );

      assertEquals(dirty.errors, [{ id: 'workspace_dirty' }]);
      assertEquals(dirty.details?.stderr, 'foreign');

      const unsafe = await assertRejects(
        () =>
          runWithTrace(tracing().trace, () =>
            RemoveWorktrees.execute({ ...input, workspaceRoot: 'relative', discardSource: true }),
          ),
        Rejection,
      );

      assertEquals(unsafe.errors, [{ id: 'permission_denied' }]);
      assertEquals(unsafe.fields, { cleanupComplete: false, cleanupRemaining: ['relative'] });
      await runWithTrace(tracing().trace, () =>
        RemoveWorktrees.execute({ ...input, discardSource: true }),
      );

      assertEquals(
        await Deno.stat(feature)
          .then(() => true)
          .catch(() => false),
        false,
      );
    }),
);

Deno.test('RemoveWorktrees preserves Git refusal and remaining paths', () =>
  withProject(async ({ feature }) => {
    const deps = dependencies();
    const path = join(feature, 'repo');
    await Deno.mkdir(path);
    await Deno.writeTextFile(join(path, 'file'), 'content');

    const git = {
      ...deps.git,
      removeWorktree: () => Promise.reject(new Rejection(['git_failed'])),
    };

    const error = await assertRejects(
      () =>
        runWithTrace(tracing().trace, () =>
          RemoveWorktrees.execute({
            ...deps,
            git,
            workspaceRoot: feature,
            projectDirectory: '/primary',
            composeProject: 'shop',
            worktrees: [{ key: 'repo', primaryPath: '/primary', path }],
            copies: [],
            discardSource: false,
          }),
        ),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'git_failed' }]);
    assertEquals(error.fields, {
      cleanupComplete: false,
      cleanupRemaining: [path, join(path, 'file')],
    });
  }),
);
