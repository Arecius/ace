import { assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { attempt } from '@/core/operation.ts';
import { Load } from '@/projects/operations/load.ts';

Deno.test('all design fixture manifests load with their exact application roots', async () => {
  const fixtures = join(dirname(dirname(fromFileUrl(import.meta.url))), 'fixtures');

  const cases = [
    { directory: 'image-only', manifest: 'ace.yaml', id: 'image-fixture', repositories: [] },
    {
      directory: 'deno-monorepo',
      manifest: 'ace.yaml',
      id: 'deno-fixture',
      repositories: ['application'],
    },
    {
      directory: 'multiple-repositories',
      manifest: 'definition/ace.yaml',
      id: 'multi-fixture',
      repositories: ['backend', 'frontend', 'definition'],
    },
    {
      directory: 'deno-drizzle',
      manifest: 'ace.yaml',
      id: 'drizzle-fixture',
      repositories: ['application'],
    },
  ];

  for (const fixture of cases) {
    const root = join(fixtures, fixture.directory);

    const loaded = await attempt(null, () =>
      Load.execute({ manifestFile: join(root, fixture.manifest) }),
    );

    assertEquals(loaded.success, true);

    if (loaded.success) {
      assertEquals(loaded.data.root, root);
      assertEquals(loaded.data.manifest.project.id, fixture.id);
      assertEquals(Object.keys(loaded.data.manifest.repositories), fixture.repositories);
    }
  }
});
