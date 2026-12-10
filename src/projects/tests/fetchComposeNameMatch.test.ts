import { assertEquals } from '@std/assert';
import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';

Deno.test('Projects.FetchComposeNameMatch recognizes truncated workspace names', async () => {
  const project = 'shop';
  const stack = 'ace-shop-a-long-workspace-nam-01234567';

  assertEquals(
    await FetchComposeNameMatch.execute({
      project,
      stack,
      workspaces: ['feature', 'a-long-workspace-name-1', 'a-long-workspace-name-2'],
    }),
    {
      workspacePart: 'a-long-workspace-nam',
      matchingWorkspaces: ['a-long-workspace-name-1', 'a-long-workspace-name-2'],
    },
  );

  assertEquals(
    await FetchComposeNameMatch.execute({
      project,
      stack,
      workspaces: ['a-long-workspace-nam', 'a-long-workspace-name-1'],
      tryWorkspacePart: true,
    }),
    {
      workspacePart: 'a-long-workspace-nam',
      matchingWorkspaces: ['a-long-workspace-nam', 'a-long-workspace-name-1'],
    },
  );
});

Deno.test('Projects.FetchComposeNameMatch checks the project prefix and hash shape', async () => {
  assertEquals(
    await FetchComposeNameMatch.execute({ project: 'shop', stack: 'ace-app-default-01234567' }),
    { workspacePart: null, matchingWorkspaces: [] },
  );

  assertEquals(
    await FetchComposeNameMatch.execute({ project: 'shop', stack: 'ace-shop-default-nohash' }),
    { workspacePart: null, matchingWorkspaces: [] },
  );
});
