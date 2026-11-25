import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { createDocker } from '@/infrastructure/docker.ts';
import { createProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createImagesPrune } from '@/stacks/operations/images-prune.ts';
import { testRoot } from './helpers/test-root.ts';
import { resultOf } from './helpers/result.ts';

await Deno.mkdir(testRoot, { recursive: true });

const trace: Trace = {
  invocationId: 'read-output',
  projectId: null,
  workspaceId: null,
  report: {},
  emit: () => {},
};

const imageCount = 1400;

// A `docker` on PATH that answers like a host with many images: `image ls` prints 1400 full IDs
// (about 100 KB, past the 64 KB kept for ordinary output), and `image inspect` describes each ID.
const fakeDocker = `#!/bin/sh
case "$1 $2" in
  "image ls")
    i=1
    while [ "$i" -le ${imageCount} ]; do
      printf 'sha256:%064d\\n' "$i"
      i=$((i + 1))
    done
    ;;
  "image inspect")
    shift 4
    for id in "$@"; do
      printf '%s\\t100\\t[]\\tnull\\n' "$id"
    done
    ;;
  "inspect big")
    # One reply of 200000 bytes and a final marker, to prove nothing is cut from the front.
    head -c 200000 /dev/zero | tr '\\0' 'x'
    printf 'END\\n'
    ;;
esac
`;

async function withFakeDocker(run: (docker: ReturnType<typeof createDocker>) => Promise<void>) {
  const root = await Deno.makeTempDir({ dir: testRoot });
  const previous = Deno.env.get('PATH') ?? '';

  try {
    const executable = join(root, 'docker');
    await Deno.writeTextFile(executable, fakeDocker);
    await Deno.chmod(executable, 0o755);
    Deno.env.set('PATH', `${root}:${previous}`);

    const docker = createDocker({
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    });

    await run(docker);
  } finally {
    Deno.env.set('PATH', previous);
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

Deno.test('docker reads return output past 64 KB whole', async () => {
  await withFakeDocker(async (docker) => {
    const result = await resultOf(() => docker.command(['inspect', 'big']));

    assert(result.success, JSON.stringify(result));
    assertEquals(result.data.truncated, false);
    assertEquals(result.data.stdout.length, 200004);
    assertEquals(result.data.stdout.slice(0, 3), 'xxx');
    assertEquals(result.data.stdout.slice(-4), 'END\n');
  });
});

Deno.test('images prune dry run reads a host with more image IDs than 64 KB holds', async () => {
  await withFakeDocker(async (docker) => {
    const result = await resultOf(() =>
      createImagesPrune({ docker, trace }).execute({
        projectId: 'shop',
        composeProject: 'ace-shop-default-11111111',
        dryRun: true,
      }),
    );

    assert(result.success, JSON.stringify(result));
    assertEquals(result.data.decisions.length, imageCount);
    assertEquals(result.data.decisions[0].id, `sha256:${'0'.repeat(63)}1`);
    assertEquals(result.data.decisions[imageCount - 1].id, `sha256:${'0'.repeat(60)}1400`);
    assertEquals(result.data.decisions[0].reason, 'foreign_owner');
    assertEquals(result.data.kept, imageCount);
    assertEquals(result.data.removed.length, 0);
  });
});
