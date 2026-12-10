import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { FetchManifest } from '@/projects/operations/fetchManifest.ts';

Deno.test(
  'Projects.FetchManifest reads a manifest without checking its definition files',
  async () => {
    const folder = await Deno.makeTempDir();
    const file = join(folder, 'ace.yaml');

    try {
      assertEquals(await FetchManifest.execute({ folder }), null);

      await Deno.writeTextFile(
        file,
        `schemaVersion: 1
project: { id: shop }
compose: { files: [compose.yaml] }
defaults: { services: [web] }
`,
      );

      const manifest = await FetchManifest.execute({ folder });

      assertEquals(manifest?.project.id, 'shop');
      assertEquals(manifest?.compose.files, ['compose.yaml']);

      await Deno.writeTextFile(file, 'project: [unclosed\n');
      assertEquals(await FetchManifest.execute({ folder }), null);

      await Deno.writeTextFile(file, 'project: { id: shop }\n');
      assertEquals(await FetchManifest.execute({ folder }), null);
    } finally {
      await Deno.remove(folder, { recursive: true });
    }
  },
);
