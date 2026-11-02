import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { endWatched, watchFolder } from './helpers/fixture-processes.ts';
import { testRoot } from './helpers/test-root.ts';

const linux = Deno.build.os === 'linux';

// Started in `cwd`, with its pid written to `pids` in `folder`, and awaited through `status`.
async function sleeper(cwd: string, pids: string) {
  const child = new Deno.Command('/bin/sh', {
    args: ['-c', 'exec sleep 30'],
    cwd,
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).spawn();

  await Deno.writeTextFile(pids, `${child.pid}\n`);

  return child;
}

Deno.test({
  name: 'what a fixture recorded in its test folder is ended, and no other process is',
  ignore: !linux,
  fn: async () => {
    const folder = join(testRoot, 'derived-fixture-processes');
    const elsewhere = join(testRoot, 'derived-fixture-processes-elsewhere');

    await Deno.remove(folder, { recursive: true }).catch(() => undefined);
    await Deno.remove(elsewhere, { recursive: true }).catch(() => undefined);
    await Deno.mkdir(folder, { recursive: true });
    await Deno.mkdir(elsewhere, { recursive: true });

    const canonicalFolder = await Deno.realPath(folder);
    const canonicalElsewhere = await Deno.realPath(elsewhere);
    const fixture = await sleeper(canonicalFolder, join(canonicalFolder, 'pids'));

    // A pid in the file that now belongs to a process working somewhere else.
    const stranger = await sleeper(canonicalElsewhere, join(canonicalFolder, 'more-pids'));

    watchFolder(canonicalFolder);
    await endWatched();

    assertEquals((await fixture.status).signal, 'SIGKILL');

    stranger.kill('SIGTERM');
    assertEquals((await stranger.status).signal, 'SIGTERM');
  },
});
