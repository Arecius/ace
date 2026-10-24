import { assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { createProcessRunner, hostEnvironment } from '@/infrastructure/process.ts';
import { testRoot } from './helpers/test-root.ts';

Deno.test(
  'public CLI reads an image-only project from its directory without Node on PATH',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });
    const root = await Deno.makeTempDir({ dir: testRoot });
    const sourceRoot = dirname(dirname(fromFileUrl(import.meta.url)));
    const runner = createProcessRunner();

    const cacheInfo = await runner.run({
      executable: Deno.execPath(),
      argv: ['info', '--json', '--no-config'],
      cwd: root,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 10000,
      signal: new AbortController().signal,
    });

    if (!cacheInfo.success || cacheInfo.data.exitCode !== 0) {
      throw new Error('Unable to resolve the read-only Deno dependency cache');
    }

    const dependencyCache = JSON.parse(cacheInfo.data.stdout).denoDir;

    async function execute(args: string[], cwd = sourceRoot) {
      return runner.run({
        executable: Deno.execPath(),
        argv: [
          'run',
          '--no-prompt',
          '--allow-read',
          '--allow-env',
          '--allow-sys=hostname',
          `--allow-write=${root}`,
          join(sourceRoot, 'src', 'cli.ts'),
          ...args,
          '--json',
        ],
        cwd,
        env: {
          ...hostEnvironment(),
          HOME: root,
          PATH: dirname(Deno.execPath()),
          DENO_DIR: dependencyCache,
          ACE_STATE_DIR: join(root, 'state'),
        },
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 20000,
        signal: new AbortController().signal,
      });
    }

    try {
      const fixture = join(sourceRoot, 'fixtures', 'image-only');
      const names = ['alpha', 'beta', 'gamma'];

      for (const name of names) {
        const directory = join(root, name);
        await Deno.mkdir(directory);
        await Deno.copyFile(join(fixture, 'ace.yaml'), join(directory, 'ace.yaml'));
        await Deno.copyFile(join(fixture, 'compose.yaml'), join(directory, 'compose.yaml'));
      }

      // Three processes at once, each in its own project folder: nothing is shared between them.
      const results = await Promise.all(
        names.flatMap((name) => [
          execute(['run'], join(root, name)),
          execute(['workspace', 'list'], join(root, name)),
        ]),
      );

      for (const result of results) {
        assertEquals(result.success, true);

        if (result.success) {
          assertEquals(result.data.exitCode, 0, result.data.stderr);
          assertEquals(result.data.stdout.trim().split('\n').length, 1);
        }
      }

      const listed = results[0];

      if (listed.success) {
        const envelope = JSON.parse(listed.data.stdout);

        assertEquals(envelope.operation, 'Tasks.List');
        assertEquals(envelope.projectId, 'image-fixture');
        assertEquals(envelope.workspace, 'default');
      }

      // Reading a project leaves no state behind: only the three project folders exist.
      assertEquals([...Deno.readDirSync(root)].map((entry) => entry.name).sort(), names);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
