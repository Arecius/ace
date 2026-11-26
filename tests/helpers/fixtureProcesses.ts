import { join } from '@std/path';

// A fixture that loops or sleeps has a deadline of its own, this long at most, so it ends by itself
// even when the test or the runner is killed. A test that fails while one runs ends it sooner:
// fixtures write down their pids in the test's folder, and `cleanTest` reads them there.
const folders = new Set<string>();
const children = new Set<Deno.ChildProcess>();

export const watchFolder = (folder: string) => folders.add(folder);

// A child that would go on holding a terminal open after its test failed.
export const watchChild = (child: Deno.ChildProcess) => children.add(child);

async function recordedPids(folder: string): Promise<string[]> {
  const entries = await Array.fromAsync(Deno.readDir(folder)).catch(() => []);
  const files = entries.filter(({ isFile }) => isFile).map(({ name }) => join(folder, name));
  const texts = await Promise.all(files.map((file) => Deno.readTextFile(file).catch(() => '')));

  return texts.flatMap((text) => text.split('\n').filter((line) => /^\d{2,}$/.test(line)));
}

// By the pid a fixture recorded, and only while that process works in the test's own folder: a pid
// can come back as somebody else's, and where there is no /proc nothing is signalled.
async function endFixtures(folder: string): Promise<void> {
  for (const pid of await recordedPids(folder)) {
    const cwd = await Deno.readLink(`/proc/${pid}/cwd`).catch(() => '');

    if (cwd === folder || cwd.startsWith(`${folder}/`)) {
      await new Deno.Command('/bin/sh', { args: ['-c', 'kill -s KILL "$0"', pid] }).output();
    }
  }
}

export async function endWatched(): Promise<void> {
  for (const folder of folders) {
    await endFixtures(folder);
  }

  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* Already exited. */
    }
  }

  folders.clear();
  children.clear();
}

type TestBody = (context: Deno.TestContext) => void | Promise<void>;
type TestOptions = Omit<Deno.TestDefinition, 'name' | 'fn'> & { name: string; fn: TestBody };

// Deno.test, and whatever the fixtures of the test left running is ended, passed or failed.
export function cleanTest(options: TestOptions): void;

export function cleanTest(name: string, fn: TestBody): void;

export function cleanTest(first: string | TestOptions, body?: TestBody): void {
  const options = typeof first === 'string' ? { name: first, fn: body as TestBody } : first;

  Deno.test({
    ...options,
    fn: async (context) => {
      try {
        await options.fn(context);
      } finally {
        await endWatched();
      }
    },
  });
}
