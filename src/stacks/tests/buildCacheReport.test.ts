import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runWithTrace, silentTrace } from '@/core/trace.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { PruneBuildCache } from '@/stacks/operations/pruneBuildCache.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

async function pruned(name: string, exitCode: number) {
  const dir = join(testRoot, `build-cache-${name}`);
  await Deno.remove(dir, { recursive: true }).catch(() => {});

  const docker = {
    command: () => Promise.resolve({ exitCode, stdout: '', stderr: '', truncated: false }),
  } as unknown as Docker;

  const trace = { ...silentTrace(), report: {} as Record<string, unknown> };

  await runWithTrace(trace, () => PruneBuildCache.execute({ docker, dir, notice: () => {} }));

  return trace.report;
}

Deno.test('the report notes a build cache prune and whether it finished', async () => {
  assertEquals(await pruned('finished', 0), {
    buildCachePrunes: [{ unusedForHours: 24, finished: true }],
  });

  assertEquals(await pruned('unfinished', 1), {
    buildCachePrunes: [{ unusedForHours: 24, finished: false }],
  });
});
