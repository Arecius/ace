import { assertEquals } from '@std/assert';
import { hasBrokenLinks } from '@/workspaces/queries/brokenLinks.ts';

const worktree = { repository: '/a/shop/api', folder: '/a/spaces/feature/api', broken: true };

const definition = {
  source: '/a/shop/ace.yaml',
  destination: '/a/spaces/feature/ace.yaml',
  link: true,
};

Deno.test(
  'a workspace has broken links when a worktree link or a definition link is broken',
  () => {
    assertEquals(
      [
        hasBrokenLinks({ worktrees: [], definitions: [] }),
        hasBrokenLinks({ worktrees: [worktree], definitions: [] }),
        hasBrokenLinks({ worktrees: [], definitions: [definition] }),
        hasBrokenLinks({ worktrees: [worktree], definitions: [definition] }),
      ],
      [false, true, true, true],
    );
  },
);
