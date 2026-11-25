import { Rejection } from '@/core/operation.ts';
import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { isSystemError } from '@/core/system-error.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createSlots } from '@/slots/operations/list.ts';
import { createResolve } from '@/projects/operations/resolve.ts';
import { resultOf } from './helpers/result.ts';
import { testRoot } from './helpers/test-root.ts';

const manifest = [
  'schemaVersion: 1',
  'project: { id: system-errors }',
  'compose: { files: [compose.yaml] }',
  'defaults: { services: [web] }',
].join('\n');

function trace(): Trace {
  return {
    invocationId: 'invocation',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };
}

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

    assertEquals(await resultOf(() => loadProject(join(root, 'missing.yaml'))), {
      success: false,
      errors: [{ id: 'manifest_invalid' }],
    });

    await Deno.writeTextFile(manifestPath, 'project: [unclosed');

    assertEquals(await resultOf(() => loadProject(manifestPath)), {
      success: false,
      errors: [{ id: 'manifest_invalid' }],
    });

    await Deno.writeTextFile(manifestPath, manifest);

    await withDefectOnRead(async () => {
      await assertRejects(() => loadProject(manifestPath), TypeError, 'defect');
    });
  });
});

Deno.test('resolving a workspace lets a defect through', async () => {
  await withProject(async (root) => {
    const resolve = createResolve({ trace: trace() });

    const empty = join(root, 'empty');
    await Deno.mkdir(empty);
    await Deno.remove(join(root, 'ace.yaml'));

    assertEquals(await resultOf(() => resolve.execute({ directory: empty })), {
      success: false,
      errors: [{ id: 'project_required' }],
    });

    await Deno.writeTextFile(join(root, 'ace.yaml'), manifest);

    await withDefectOnRead(async () => {
      await assertRejects(() => resolve.execute({ directory: root }), TypeError, 'defect');
    });
  });
});

Deno.test('listing the slots lets a defect in finding their folder through', async () => {
  const docker = {
    command: () => Promise.reject(new Rejection(['docker_unavailable'])),
  } as unknown as Docker;

  const unreadable = createSlots({
    docker,
    slotsDir: () => join(testRoot, 'no-such-slots', 'a\0b'),
    trace: trace(),
  });

  const broken = createSlots({
    docker,
    slotsDir: () => {
      throw new TypeError('defect');
    },
    trace: trace(),
  });

  assertEquals(await resultOf(() => unreadable.execute()), {
    success: false,
    errors: [{ id: 'slot_pool_unusable' }],
  });

  await assertRejects(() => broken.execute(), TypeError, 'defect');
});
