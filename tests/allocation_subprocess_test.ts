import { assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import type { OperationResult } from '@/core/operation.ts';
import type { Registry, Workspace } from '@/workspaces/schemas.ts';
import { createState } from '@/infrastructure/state.ts';

const sourceRoot = dirname(fromFileUrl(import.meta.url));
const testRoot = '/private/tmp/ace-tests';

function spawnAllocate(stateDir: string, root: string, name: string): Deno.ChildProcess {
  return new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--no-prompt',
      '--config',
      join(sourceRoot, '..', 'deno.json'),
      '--allow-read',
      '--allow-env',
      '--allow-sys=hostname',
      `--allow-write=${testRoot}`,
      '--allow-net=127.0.0.1',
      '--allow-run=deno,git,/bin/ln',
      join(sourceRoot, 'helpers', 'allocate-workspace.ts'),
      stateDir,
      root,
      name,
    ],
    cwd: sourceRoot,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
}

function collectOutput(process: Deno.ChildProcess): Promise<{ exitCode: number; stdout: string }> {
  return process.output().then((status) => {
    const stdout = new TextDecoder().decode(status.stdout);

    return { exitCode: status.code ?? -1, stdout };
  });
}

function parseOutput(
  stdout: string,
): { success: boolean; errors: string[]; workspace: unknown } | null {
  const trimmed = stdout.trim();

  if (!trimmed) {
    return null;
  }

  return JSON.parse(trimmed);
}

function readRegistry(stateDir: string): Promise<OperationResult<Registry>> {
  return createState(stateDir).read();
}

Deno.test(
  'four concurrent allocations produce four distinct workspaces with eight unique ports',
  async () => {
    const parentDir = join(testRoot, `alloc-concurrent-${crypto.randomUUID()}`);
    const stateDir = join(parentDir, 'state');

    try {
      await Deno.mkdir(stateDir, { recursive: true });

      const processes = [];

      for (let n = 1; n <= 4; n += 1) {
        const root = join(parentDir, `w${n}`);

        const child = spawnAllocate(stateDir, root, `w${n}`);

        processes.push(collectOutput(child));
      }

      const results = await Promise.all(processes);

      assertEquals(results.length, 4);

      for (const result of results) {
        assertEquals(result.exitCode, 0);
      }

      const parsed = results.map((result) => parseOutput(result.stdout));

      for (const entry of parsed) {
        assertEquals(entry !== null, true);
        assertEquals(entry!.success, true);
      }

      const registry = await readRegistry(stateDir);

      assertEquals(registry.success, true);

      const workspaceEntries: Workspace[] = Object.values(
        (registry as { success: true; data: Registry }).data.workspaces,
      );

      assertEquals(workspaceEntries.length, 4);

      const workspaceIds = workspaceEntries.map((w) => w.id);
      const namespaces = workspaceEntries.map((w) => w.composeProject);

      assertEquals(new Set(workspaceIds).size, 4);
      assertEquals(new Set(namespaces).size, 4);

      const allPorts = (registry as { success: true; data: Registry }).data.reservations.map(
        (r) => r.port,
      );

      const distinctPorts = new Set(allPorts);

      assertEquals(distinctPorts.size, 8);
      assertEquals((registry as { success: true; data: Registry }).data.reservations.length, 8);

      for (const entry of parsed) {
        const ws = entry!.workspace as { id: string; reservations: { port: number }[] };

        assertEquals(ws.reservations.length, 2);
      }
    } finally {
      await Deno.remove(parentDir, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test('concurrent duplicate name produces exactly one success and one conflict', async () => {
  const parentDir = join(testRoot, `alloc-dup-${crypto.randomUUID()}`);
  const stateDir = join(parentDir, 'state');

  try {
    await Deno.mkdir(stateDir, { recursive: true });

    const childA = spawnAllocate(stateDir, join(parentDir, 'dup-a'), 'dup');
    const childB = spawnAllocate(stateDir, join(parentDir, 'dup-b'), 'dup');

    const [resultA, resultB] = await Promise.all([collectOutput(childA), collectOutput(childB)]);

    assertEquals(resultA.exitCode, 0);
    assertEquals(resultB.exitCode, 0);

    const parsedA = parseOutput(resultA.stdout);
    const parsedB = parseOutput(resultB.stdout);

    assertEquals(parsedA !== null, true);
    assertEquals(parsedB !== null, true);

    const successes = [parsedA!.success, parsedB!.success].filter(Boolean).length;

    assertEquals(successes, 1);

    const failures = [parsedA, parsedB].filter((p) => !p!.success);

    assertEquals(failures.length, 1);
    const failureErrors = failures[0]!.errors;

    assertEquals(failureErrors.length, 1);
    const allowed = ['workspace_exists', 'operation_busy'];

    assertEquals(allowed.includes(failureErrors[0]), true);

    const registry = await readRegistry(stateDir);

    assertEquals(registry.success, true);

    const dupWorkspaces: Workspace[] = Object.values(
      (registry as { success: true; data: Registry }).data.workspaces,
    ).filter((w) => w.name === 'dup');

    assertEquals(dupWorkspaces.length, 1);
  } finally {
    await Deno.remove(parentDir, { recursive: true }).catch(() => {});
  }
});
