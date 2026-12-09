import { assertEquals } from '@std/assert';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import { savedVariant, variantFile } from '@/stacks/lib/variants.ts';
import { writeVariant } from '@/stacks/operations/derive.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const composeProject = 'ace-shop-feature-abcd1234';
const online = { name: 'online', set: { CRU_X: '1' } };

// The variant the workspace's file says for the stack, as `Stacks.Derive` reads it.
async function readVariant(workspaceRoot: string, stack: string) {
  return savedVariant(
    await Deno.readTextFile(variantFile(workspaceRoot)).catch(missingAsNull),
    stack,
  );
}

async function withWorkspace(run: (workspaceRoot: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(
    await Deno.makeTempDir({ dir: testRoot, prefix: 'variants-' }),
  );

  try {
    await run(folder);
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

// Gives the file a modification time that a later write would show.
async function backdate(file: string): Promise<number> {
  const past = new Date('2020-01-01T00:00:00Z');

  await Deno.utime(file, past, past);

  return (await Deno.stat(file)).mtime?.getTime() ?? 0;
}

Deno.test('writeVariant saves the variant of the stack when no file is there', () =>
  withWorkspace(async (workspaceRoot) => {
    await writeVariant({ workspaceRoot, composeProject, variant: online });

    assertEquals(await readVariant(workspaceRoot, composeProject), online);
    assertEquals(
      await Deno.readTextFile(variantFile(workspaceRoot)),
      `{\n  "stack": "${composeProject}",\n  "variant": "online",\n  "set": {\n    "CRU_X": "1"\n  }\n}\n`,
    );
  }),
);

Deno.test('writeVariant leaves the file alone when it already says the same', () =>
  withWorkspace(async (workspaceRoot) => {
    await writeVariant({ workspaceRoot, composeProject, variant: online });

    const before = await backdate(variantFile(workspaceRoot));

    await writeVariant({ workspaceRoot, composeProject, variant: online });

    assertEquals((await Deno.stat(variantFile(workspaceRoot))).mtime?.getTime(), before);
  }),
);

Deno.test('writeVariant rewrites the file when the variant, the stack or the content differs', () =>
  withWorkspace(async (workspaceRoot) => {
    await writeVariant({ workspaceRoot, composeProject, variant: online });

    const before = await backdate(variantFile(workspaceRoot));
    const other = { name: null, set: { CRU_X: '2' } };

    await writeVariant({ workspaceRoot, composeProject, variant: other });

    assertEquals(await readVariant(workspaceRoot, composeProject), other);
    assertEquals((await Deno.stat(variantFile(workspaceRoot))).mtime?.getTime() !== before, true);

    const changed = await backdate(variantFile(workspaceRoot));

    await writeVariant({
      workspaceRoot,
      composeProject: 'ace-shop-other-11111111',
      variant: other,
    });

    assertEquals(await readVariant(workspaceRoot, 'ace-shop-other-11111111'), other);
    assertEquals((await Deno.stat(variantFile(workspaceRoot))).mtime?.getTime() !== changed, true);

    await Deno.writeTextFile(variantFile(workspaceRoot), 'not json');
    await writeVariant({ workspaceRoot, composeProject, variant: other });

    assertEquals(await readVariant(workspaceRoot, composeProject), other);
  }),
);

Deno.test(
  'writeVariant leaves no file for a stack without a variant, and no error without one',
  () =>
    withWorkspace(async (workspaceRoot) => {
      await writeVariant({
        workspaceRoot,
        composeProject,
        variant: { name: null, set: {} },
      });

      assertEquals(await readVariant(workspaceRoot, composeProject), null);

      await writeVariant({ workspaceRoot, composeProject, variant: online });
      await writeVariant({ workspaceRoot, composeProject, variant: { name: null, set: {} } });

      assertEquals(await readVariant(workspaceRoot, composeProject), null);
    }),
);
