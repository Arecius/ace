import { assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { createProcessRunner, hostEnvironment } from '@/infrastructure/process.ts';

Deno.test('public CLI registers and lists an image-only project without Node on PATH', async () => {
  const testRoot = '/private/tmp/ace-tests';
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

  async function execute(args: string[]) {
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
      cwd: sourceRoot,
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
    const manifest = join(sourceRoot, 'fixtures', 'image-only', 'ace.yaml');
    const registration = await execute(['project', 'register', manifest]);
    assertEquals(registration.success, true);

    if (!registration.success) {
      return;
    }

    assertEquals(registration.data.exitCode, 0, registration.data.stderr);
    assertEquals(registration.data.stdout.trim().split('\n').length, 1);
    const registered = JSON.parse(registration.data.stdout);
    assertEquals(registered.result.data.projectId, 'image-fixture');
    assertEquals(registered.operation, 'Projects.Register');

    const listed = await execute(['project', 'list']);
    assertEquals(listed.success, true);

    if (listed.success) {
      assertEquals(listed.data.exitCode, 0, listed.data.stderr);
      const envelope = JSON.parse(listed.data.stdout);
      assertEquals(envelope.result.data.length, 1);
      assertEquals(envelope.result.data[0].id, registered.result.data.installationId);
    }

    const parallelManifests = [];

    for (const name of ['alpha', 'beta', 'gamma']) {
      const directory = join(root, name);
      await Deno.mkdir(directory);
      await Deno.copyFile(manifest, join(directory, 'ace.yaml'));
      await Deno.copyFile(
        join(sourceRoot, 'fixtures', 'image-only', 'compose.yaml'),
        join(directory, 'compose.yaml'),
      );

      parallelManifests.push(join(directory, 'ace.yaml'));
    }

    const registrations = await Promise.all(
      parallelManifests.map((path) => execute(['project', 'register', path])),
    );

    for (const registrationResult of registrations) {
      assertEquals(registrationResult.success, true);

      if (registrationResult.success) {
        assertEquals(registrationResult.data.exitCode, 0, registrationResult.data.stderr);
      }
    }

    const finalList = await execute(['project', 'list']);
    assertEquals(finalList.success, true);

    if (finalList.success) {
      assertEquals(JSON.parse(finalList.data.stdout).result.data.length, 4);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
