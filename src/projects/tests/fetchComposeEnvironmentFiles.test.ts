import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { FetchComposeEnvironmentFiles } from '@/projects/operations/fetchComposeEnvironmentFiles.ts';
import { ManifestSchema } from '@/projects/projects.ts';

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml', 'override.yaml', 'missing.yaml'], profiles: ['jobs'] },
  defaults: { services: ['web', 'manual'] },
});

Deno.test(
  'Projects.FetchComposeEnvironmentFiles finds the files active services read',
  async () => {
    const projectRoot = await Deno.makeTempDir();

    try {
      await Deno.writeTextFile(
        join(projectRoot, 'compose.yaml'),
        `services:
  web:
    env_file: [env/web, ../outside]
  worker:
    profiles: [jobs]
    env_file: [./env/worker]
  skipped:
    profiles: [disabled]
    env_file: [env/skipped]
  manual:
    profiles: [disabled]
    env_file: [env/manual]
`,
      );

      await Deno.writeTextFile(
        join(projectRoot, 'override.yaml'),
        `services:
  web:
    env_file: [./env/web, env/override]
`,
      );

      assertEquals(await FetchComposeEnvironmentFiles.execute({ manifest, projectRoot }), [
        '.env',
        'env/web',
        'env/override',
        'env/worker',
        'env/manual',
      ]);
    } finally {
      await Deno.remove(projectRoot, { recursive: true });
    }
  },
);

Deno.test(
  'Projects.FetchComposeEnvironmentFiles keeps .env when no service entries can be read',
  async () => {
    const projectRoot = await Deno.makeTempDir();

    try {
      await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), 'services: [web\n');

      assertEquals(await FetchComposeEnvironmentFiles.execute({ manifest, projectRoot }), ['.env']);
    } finally {
      await Deno.remove(projectRoot, { recursive: true });
    }
  },
);
