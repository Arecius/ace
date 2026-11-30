import { assertEquals } from '@std/assert';
import { ComposeSchema } from '@/infrastructure/composeModel.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { seededKeys } from '@/volumes/lib/seededKeys.ts';

Deno.test('seededKeys selects declared non-external volumes from another workspace', () => {
  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['db'] },
    resources: {
      volumes: {
        data: { seed: 'default' },
        own: { seed: 'feature' },
        external: { seed: 'default' },
        missing: { seed: 'default' },
      },
    },
  });

  const model = ComposeSchema.parse({
    services: {},
    volumes: { data: {}, own: {}, external: { external: true } },
    networks: {},
  });

  assertEquals(seededKeys({ manifest, model, workspaceName: 'feature' }), [['data', 'default']]);
});
