import { assertEquals } from '@std/assert';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/validation.ts';
import { closure, cyclePath } from '@/workspaces/selection.ts';
import { contains } from '@/infrastructure/paths.ts';
import {
  createProcessRunner,
  hostEnvironment,
  processSucceeded,
} from '@/infrastructure/process.ts';
import { allocatePorts, endpointURL, owns } from '@/workspaces/identity.ts';
import { ComposeSchema, plan } from '@/stacks/plan.ts';
import { createState } from '@/infrastructure/state.ts';
import { succeed } from '@/core/operation.ts';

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

Deno.test('runtime, build and source closures are independent', () => {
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
    plan(manifest, model, ['worker']),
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
    succeed(['validate', 'check', 'prepare', 'test']),
  );

  assertEquals(
    cyclePath(['alpha'], {
      alpha: ['beta'],
      beta: ['alpha'],
    }),
    ['alpha', 'beta', 'alpha'],
  );

  assertEquals(
    closure(['alpha'], {
      alpha: ['beta'],
      beta: ['alpha'],
    }),
    {
      success: false,
      errors: ['dependency_cycle'],
    },
  );
});

Deno.test('containment excludes similarly prefixed siblings', () => {
  assertEquals(contains('/tmp/app', '/tmp/app-feature'), false);
  assertEquals(contains('/tmp/app', '/tmp/app/child'), true);
});

Deno.test('ports skip reservations and listeners and render expected URL', async () => {
  const id = crypto.randomUUID();

  const allocated = await allocatePorts({
    manifest,
    workspaceId: id,
    daemonId: 'local',
    reservations: [
      {
        daemonId: 'other',
        host: '127.0.0.1',
        port: 20000,
        protocol: 'tcp',
        workspaceId: crypto.randomUUID(),
        key: 'web',
      },
    ],
    available: (port) => Promise.resolve(port !== 20001),
  });

  assertEquals(
    allocated,
    succeed([
      {
        daemonId: 'local',
        host: '127.0.0.1' as const,
        port: 20002,
        protocol: 'tcp' as const,
        workspaceId: id,
        key: 'web',
      },
    ]),
  );

  if (allocated.success) {
    assertEquals(endpointURL(manifest, allocated.data, 'web'), 'http://127.0.0.1:20002/api');
  }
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

Deno.test('ownership requires exact workspace labels', () => {
  assertEquals(owns({ 'dev.ace.workspace': 'B' }, { 'dev.ace.workspace': 'A' }), false);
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

  assertEquals(result.success, true);

  if (result.success) {
    assertEquals(result.data.stdout, `${JSON.stringify(args)}\n`);
    assertEquals(processSucceeded(result.data), true);
  }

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

Deno.test(
  'registry fresh mutations preserve concurrent updates and reject corruption',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });
    const directory = await Deno.makeTempDir({ dir: testRoot });

    try {
      const state = createState(directory);

      const results = await Promise.all(
        Array.from({ length: 4 }, () => state.update(crypto.randomUUID(), () => succeed(true))),
      );

      assertEquals(
        results,
        Array.from({ length: 4 }, () => succeed(true)),
      );

      const registry = await state.read();
      assertEquals(registry.success && registry.data.revision, 4);
      await Deno.writeTextFile(`${directory}/registry.json`, 'broken');
      assertEquals(await state.read(), {
        success: false,
        errors: ['state_invalid'],
      });
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);
