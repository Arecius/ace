import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { resultOf } from './helpers/result.ts';

type NameInput = { project: string; workspace: string; folder: string };

async function nameOf(input: NameInput): Promise<string> {
  const result = await resultOf(() => FetchComposeName.execute(input));

  assert(result.success);

  return result.data;
}

Deno.test('compose project name joins project, workspace and the folder hash', async () => {
  assertEquals(
    await nameOf({ project: 'shop', workspace: 'default', folder: '/tmp/work/shop' }),
    'ace-shop-default-dc30e1f6',
  );
});

Deno.test('the same project and workspace in two folders get different names', async () => {
  const first = await nameOf({
    project: 'shop',
    workspace: 'default',
    folder: '/tmp/work/shop',
  });

  const second = await nameOf({
    project: 'shop',
    workspace: 'default',
    folder: '/tmp/work/shop-2',
  });

  assertEquals(second, 'ace-shop-default-b5086f6d');
  assertNotEquals(first, second);
});

Deno.test('the same input always gives the same name', async () => {
  const input = { project: 'shop', workspace: 'feature-x', folder: '/tmp/work/shop-ws/feature-x' };

  assertEquals(await nameOf(input), await nameOf(input));
});

Deno.test('long names are truncated and the result is a valid Compose project name', async () => {
  const name = await nameOf({
    project: 'a-very-long-project-identifier-here',
    workspace: 'Feature/Branch_With.Odd Chars-and-more-text',
    folder: '/tmp/work/shop',
  });

  assertEquals(name.startsWith('ace-a-very-long-project-'), true);
  assertEquals(name.length <= 63, true);
  assert(/^[a-z0-9][a-z0-9_-]*$/.test(name));
  assertEquals(name.split('-').at(-1)?.length, 8);
});

Deno.test('the folder is normalised before hashing', async () => {
  for (const folder of ['/tmp/work/shop/', '/tmp/work/./x/../shop', '/tmp//work/shop']) {
    assertEquals(
      await nameOf({ project: 'shop', workspace: 'default', folder }),
      'ace-shop-default-dc30e1f6',
    );
  }
});

Deno.test('an uppercase workspace name gives the lowercase Compose name', async () => {
  assertEquals(
    await nameOf({ project: 'shop', workspace: 'Feature-X', folder: '/tmp/work/shop' }),
    'ace-shop-feature-x-dc30e1f6',
  );
});

Deno.test('the project part is sanitised like the workspace part', async () => {
  assertEquals(
    await nameOf({ project: 'Shop App', workspace: 'default', folder: '/tmp/work/shop' }),
    'ace-shop-app-default-dc30e1f6',
  );
});

Deno.test('an empty project or workspace is rejected as invalid input', async () => {
  assertEquals(
    await resultOf(() =>
      FetchComposeName.execute({ project: '', workspace: 'default', folder: '/tmp/work/shop' }),
    ),
    { success: false, errors: [{ id: 'project_name_invalid' }] },
  );

  assertEquals(
    await resultOf(() =>
      FetchComposeName.execute({ project: 'shop', workspace: '', folder: '/tmp/work/shop' }),
    ),
    { success: false, errors: [{ id: 'workspace_name_invalid' }] },
  );
});
