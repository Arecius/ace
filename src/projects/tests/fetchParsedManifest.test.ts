import { assertEquals } from '@std/assert';
import { FetchParsedManifest } from '@/projects/operations/fetchParsedManifest.ts';

const text = [
  'schemaVersion: 1',
  'project: { id: shop }',
  'compose: { files: [compose.yaml] }',
  'defaults: { services: [web] }',
];

Deno.test('Projects.FetchParsedManifest reads the text of an ace.yaml', async () => {
  const manifest = await FetchParsedManifest.execute({ text: text.join('\n') });

  assertEquals(manifest?.project.id, 'shop');
  assertEquals(manifest?.compose.files, ['compose.yaml']);
});

Deno.test('Projects.FetchParsedManifest gives null for no YAML or no ace.yaml', async () => {
  assertEquals(await FetchParsedManifest.execute({ text: 'project: [' }), null);
  assertEquals(await FetchParsedManifest.execute({ text: 'project: { id: shop }' }), null);
});
