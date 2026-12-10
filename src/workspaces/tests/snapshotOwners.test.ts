import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { parse } from '@std/yaml';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { ManifestSchema } from '@/projects/projects.ts';
import { FetchSnapshotOwners } from '@/workspaces/operations/fetchSnapshotOwners.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

const text = [
  'schemaVersion: 1',
  'project: { id: shop }',
  'compose: { files: [compose.yaml] }',
  'defaults: { services: [web] }',
].join('\n');

Deno.test('the label says whose a snapshot is, and the stack name only without one', async () => {
  const made = join(testRoot, 'snapshot-owners');
  await Deno.remove(made, { recursive: true }).catch(() => {});

  for (const folder of ['mine', 'theirs']) {
    await Deno.mkdir(join(made, folder), { recursive: true });
    await Deno.writeTextFile(join(made, folder, 'ace.yaml'), text);
  }

  const base = await canonical(made);
  const projectRoot = join(base, 'mine');

  const manifest = ManifestSchema.parse(parse(text));

  const stack = await FetchComposeName.execute({
    project: 'shop',
    workspace: 'default',
    folder: projectRoot,
  });

  const owners = await FetchSnapshotOwners.execute({
    manifest,
    projectRoot,
    snapshots: [
      // A stack name no folder answers to: only the label can say it.
      { name: 'labelled', stack: 'ace-shop-removed-00000000', checkout: projectRoot },
      // The label wins over the name.
      { name: 'theirs', stack, checkout: join(base, 'theirs') },
      { name: 'moved', stack, checkout: join(base, 'before') },
      { name: 'older', stack, checkout: '' },
      { name: 'older-elsewhere', stack: 'ace-shop-default-00000000', checkout: '' },
    ],
  });

  assertEquals([...owners.own].sort(), ['labelled', 'older']);
  assertEquals([...owners.gone], ['moved']);
});
