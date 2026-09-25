import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { loadProject } from '@/projects/load.ts';

Deno.test(
  'manifest loader rejects duplicate keys and task files escaping their repository',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });
    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const manifestPath = join(root, 'ace.yaml');
      await Deno.writeTextFile(join(root, 'compose.yaml'), 'services: { web: { image: nginx } }');

      const definition = [
        'schemaVersion: 1',
        'project: { id: loading-fixture }',
        'compose: { files: [compose.yaml] }',
        'defaults: { services: [web] }',
      ].join('\n');

      await Deno.writeTextFile(manifestPath, `${definition}\nschemaVersion: 1\n`);
      assertEquals(await loadProject(manifestPath), {
        success: false,
        errors: ['manifest_invalid'],
      });

      await Deno.writeTextFile(
        manifestPath,
        `${definition}\ntasks:\n  check:\n    service: web\n    argv: ["true"]\n    effect: read-only\n    environmentFiles: [../outside.env]\n`,
      );

      assertEquals(await loadProject(manifestPath), {
        success: false,
        errors: ['task_environment_path_invalid'],
      });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
