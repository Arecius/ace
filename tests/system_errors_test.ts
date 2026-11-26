import { Rejection } from '@/core/operation.ts';
import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { isSystemError } from '@/core/system-error.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { List as SlotsList } from '@/slots/operations/list.ts';
import { Resolve } from '@/projects/operations/resolve.ts';
import { Load } from '@/projects/operations/load.ts';
import { resultOf } from './helpers/result.ts';
import { testRoot } from './helpers/test-root.ts';

const manifest = [
  'schemaVersion: 1',
  'project: { id: system-errors }',
  'compose: { files: [compose.yaml] }',
  'defaults: { services: [web] }',
].join('\n');

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await canonical(await Deno.makeTempDir({ dir: testRoot }));

  try {
    await Deno.writeTextFile(join(root, 'ace.yaml'), manifest);
    await Deno.writeTextFile(join(root, 'compose.yaml'), 'services: { web: { image: nginx } }');
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// Stands for a defect in Ace's own code while it reads a file: an error the system did not raise.
async function withDefectOnRead(run: () => Promise<void>): Promise<void> {
  const original = Deno.readTextFile;

  Deno.readTextFile = () => Promise.reject(new TypeError('defect'));

  try {
    await run();
  } finally {
    Deno.readTextFile = original;
  }
}

Deno.test('a system error is one the operating system or Deno raised', async () => {
  const missing = await Deno.readTextFile(join(testRoot, 'no-such-file')).catch((error) => error);
  const tooLong = Object.assign(new Error('File name too long'), { code: 'ENAMETOOLONG' });

  assertEquals(isSystemError(missing), true);
  assertEquals(isSystemError(tooLong), true);
  assertEquals(isSystemError(new Deno.errors.BadResource('closed')), true);
  assertEquals(isSystemError(new TypeError('defect')), false);
  assertEquals(isSystemError(new SyntaxError('defect')), false);
  assertEquals(isSystemError('defect'), false);
});

Deno.test('loading a project reports a file it cannot use and lets a defect through', async () => {
  await withProject(async (root) => {
    const manifestPath = join(root, 'ace.yaml');

    assertEquals(await resultOf(() => Load.execute({ manifestFile: join(root, 'missing.yaml') })), {
      success: false,
      errors: [{ id: 'manifest_invalid' }],
    });

    await Deno.writeTextFile(manifestPath, 'project: [unclosed');

    assertEquals(await resultOf(() => Load.execute({ manifestFile: manifestPath })), {
      success: false,
      errors: [{ id: 'manifest_invalid' }],
    });

    await Deno.writeTextFile(manifestPath, manifest);

    await withDefectOnRead(async () => {
      await assertRejects(() => Load.execute({ manifestFile: manifestPath }), TypeError, 'defect');
    });
  });
});

Deno.test('resolving a workspace lets a defect through', async () => {
  await withProject(async (root) => {
    const empty = join(root, 'empty');
    await Deno.mkdir(empty);
    await Deno.remove(join(root, 'ace.yaml'));

    assertEquals(await resultOf(() => Resolve.execute({ directory: empty })), {
      success: false,
      errors: [{ id: 'project_required' }],
    });

    await Deno.writeTextFile(join(root, 'ace.yaml'), manifest);

    await withDefectOnRead(async () => {
      await assertRejects(() => Resolve.execute({ directory: root }), TypeError, 'defect');
    });
  });
});

Deno.test('listing the slots lets a defect in finding their folder through', async () => {
  const docker = {
    command: () => Promise.reject(new Rejection(['docker_unavailable'])),
  } as unknown as Docker;

  const unreadable = {
    docker,
    slotsDir: () => join(testRoot, 'no-such-slots', 'a\0b'),
  };

  const broken = {
    docker,
    slotsDir: (): string => {
      throw new TypeError('defect');
    },
  };

  assertEquals(await resultOf(() => SlotsList.execute(unreadable)), {
    success: false,
    errors: [{ id: 'slot_pool_unusable' }],
  });

  await assertRejects(() => SlotsList.execute(broken), TypeError, 'defect');
});
