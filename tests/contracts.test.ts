import { assertEquals, assertThrows } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { closure, cyclePath } from '@/core/graph.ts';
import { contains } from '@/infrastructure/paths.ts';
import { hostEnvironment, processSucceeded } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { Rejection, succeed } from '@/core/operation.ts';
import { ComposeSchema } from '@/docker/docker.ts';
import { resultOf } from './helpers/result.ts';

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'fixture' },
  compose: { files: ['compose.yaml'] },
  defaults: { services: ['worker'] },
  repositories: {
    backend: {
      path: 'backend',
      requires: ['library'],
    },
    library: { path: 'library' },
  },
  services: {
    server: {
      repositories: ['backend'],
      buildOwner: 'server',
    },
    worker: {
      repositories: ['backend'],
      buildOwner: 'server',
    },
  },
  ports: {
    web: {
      service: 'web',
      target: 80,
      variable: 'ACE_PORT_WEB',
      preferred: 20000,
    },
  },
  endpoints: {
    web: {
      service: 'web',
      port: 'web',
      path: '/api',
    },
  },
});

Deno.test('runtime, build and source closures are independent', async () => {
  const model = ComposeSchema.parse({
    services: {
      worker: {
        image: 'fixture-server',
        depends_on: { db: {} },
      },
      server: {
        image: 'fixture-server',
        build: { context: '.' },
        depends_on: { db: {} },
      },
      db: {},
      web: { depends_on: { server: {} } },
    },
  });

  assertEquals(
    await resultOf(() => plan(manifest, model, ['worker'])),
    succeed({
      roots: ['worker'],
      runtime: ['db', 'worker'],
      builds: ['server'],
      repositories: ['library', 'backend'],
    }),
  );
});

Deno.test('task diamond executes once and cycles retain exact path', () => {
  assertEquals(
    closure(['test'], {
      test: ['prepare', 'check'],
      prepare: ['validate'],
      check: ['validate'],
      validate: [],
    }),
    ['validate', 'check', 'prepare', 'test'],
  );

  assertEquals(
    cyclePath(['alpha'], {
      alpha: ['beta'],
      beta: ['alpha'],
    }),
    ['alpha', 'beta', 'alpha'],
  );

  assertEquals(
    assertThrows(() => closure(['alpha'], { alpha: ['beta'], beta: ['alpha'] }), Rejection).errors,
    [{ id: 'dependency_cycle' }],
  );

  assertEquals(assertThrows(() => closure(['alpha'], { alpha: ['missing'] }), Rejection).errors, [
    { id: 'reference_unknown' },
  ]);
});

Deno.test('containment excludes similarly prefixed siblings', () => {
  assertEquals(contains('/tmp/app', '/tmp/app-feature'), false);
  assertEquals(contains('/tmp/app', '/tmp/app/child'), true);
});

Deno.test('manifest rejects missing, unknown and invalid references', () => {
  assertEquals(ManifestSchema.safeParse({}).success, false);
  assertEquals(
    ManifestSchema.safeParse({
      ...manifest,
      schemaVersion: 2,
    }).success,
    false,
  );

  assertEquals(
    ManifestSchema.safeParse({
      ...manifest,
      unexpected: true,
    }).success,
    false,
  );

  assertEquals(
    validateReferences({
      ...manifest,
      defaults: {
        ...manifest.defaults,
        endpoint: 'missing',
      },
    }),
    ['endpoint_invalid'],
  );
});

Deno.test('process keeps argv literal and bounded tails; signal cannot succeed', async () => {
  const runner = createProcessRunner();
  const args = ['one two', '--flag=three', '$(touch sentinel)'];

  const result = await runner.run({
    executable: Deno.execPath(),
    argv: ['eval', 'console.log(JSON.stringify(Deno.args))', '--', ...args],
    cwd: Deno.cwd(),
    env: hostEnvironment(),
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });

  assertEquals(result.stdout, `${JSON.stringify(args)}\n`);
  assertEquals(processSucceeded(result), true);

  assertEquals(
    processSucceeded({
      exitCode: null,
      signal: 'SIGTERM',
      cancelled: true,
      timedOut: false,
      stdout: '',
      stderr: '',
      truncated: false,
    }),
    false,
  );
});
