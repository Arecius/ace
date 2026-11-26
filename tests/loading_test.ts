import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { Load } from '@/projects/operations/load.ts';
import { testRoot } from './helpers/test-root.ts';
import { resultOf } from './helpers/result.ts';

Deno.test(
  'manifest loader rejects duplicate keys and task files escaping their repository',
  async () => {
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
      assertEquals(await resultOf(() => Load.execute({ manifestFile: manifestPath })), {
        success: false,
        errors: [{ id: 'manifest_invalid' }],
      });

      await Deno.writeTextFile(
        manifestPath,
        `${definition}\ntasks:\n  check:\n    service: web\n    argv: ["true"]\n    environmentFiles: [../outside.env]\n`,
      );

      assertEquals(await resultOf(() => Load.execute({ manifestFile: manifestPath })), {
        success: false,
        errors: [{ id: 'task_environment_path_invalid' }],
      });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
