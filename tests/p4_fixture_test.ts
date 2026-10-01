import { assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { parse } from '@std/yaml';
import { loadProject } from '@/projects/load.ts';

const root = join(dirname(dirname(fromFileUrl(import.meta.url))), 'fixtures', 'deno-drizzle');

type ComposeService = {
  image?: string;
  environment?: Record<string, string>;
  volumes?: string[];
};

Deno.test('deno-drizzle manifest declares bootstrap, seed and test-only tasks', async () => {
  const loaded = await loadProject(join(root, 'ace.yaml'));

  assertEquals(loaded.success, true);

  if (!loaded.success) {
    return;
  }

  const { manifest } = loaded.data;

  assertEquals(loaded.data.root, root);
  assertEquals(loaded.data.unresolvedDefinitions, []);
  assertEquals(manifest.project.id, 'drizzle-fixture');
  assertEquals(manifest.defaults.services, ['app']);
  assertEquals(manifest.startup.tasks, ['migrate']);
  assertEquals(Object.keys(manifest.tasks), ['migrate', 'seed', 'test', 'db:generate']);
  assertEquals(manifest.services.test?.kind, 'oneshot');

  assertEquals(manifest.resources.volumes, {
    database: { scope: 'workspace', persistent: true, purpose: 'development' },
    'test-database': { scope: 'workspace', persistent: true, purpose: 'test' },
  });

  const { migrate, seed, test } = manifest.tasks;

  assertEquals(
    [migrate?.service, migrate?.requires, migrate?.argv, migrate?.effect, migrate?.affectedVolumes],
    ['app', ['db'], ['deno', 'task', 'migrate'], 'idempotent-bootstrap', ['database']],
  );

  assertEquals(
    [seed?.service, seed?.dependsOn, seed?.argv, seed?.effect, seed?.affectedVolumes],
    ['app', ['migrate'], ['deno', 'task', 'seed'], 'writes-data', ['database']],
  );

  assertEquals(
    [test?.service, test?.requires, test?.argv, test?.effect, test?.affectedVolumes],
    ['test', ['test-db'], ['deno', 'task', 'test'], 'writes-test-data', ['test-database']],
  );

  assertEquals(test?.forwardArgs, 'append');

  const generate = manifest.tasks['db:generate'];

  assertEquals(
    [generate?.service, generate?.requires, generate?.argv, generate?.effect],
    ['migrator', ['db'], ['drizzle-kit', 'generate'], 'writes-source'],
  );
});

Deno.test('deno-drizzle compose keeps development and test databases apart', async () => {
  const compose = parse(await Deno.readTextFile(join(root, 'compose.yaml'))) as {
    services: Record<string, ComposeService>;
    volumes: Record<string, unknown>;
  };

  const { app, test, db } = compose.services;
  const testDb = compose.services['test-db'];

  assertEquals(Object.keys(compose.volumes), ['database', 'test-database']);
  assertEquals(
    [db?.image, testDb?.image],
    [
      'postgres@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94',
      'postgres@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94',
    ],
  );

  assertEquals(db?.volumes, ['database:/var/lib/postgresql/data']);
  assertEquals(testDb?.volumes, ['test-database:/var/lib/postgresql/data']);
  assertEquals(app?.environment?.DATABASE_URL, 'postgres://ace:ace@db:5432/app_development');
  assertEquals(test?.environment?.DATABASE_URL, 'postgres://ace:ace@test-db:5432/app_test');
});

Deno.test('deno-drizzle pins its runtime image and dependency versions', async () => {
  const dockerfile = await Deno.readTextFile(join(root, 'Dockerfile'));

  const config = JSON.parse(await Deno.readTextFile(join(root, 'deno.json'))) as {
    imports: Record<string, string>;
  };

  assertEquals(
    dockerfile.split('\n')[0],
    'FROM denoland/deno:2.4.5@sha256:d0f3854232ab56efe1ed8af32a6042fce67f75027c4f473e7543ae15a19d0fd6',
  );

  assertEquals(config.imports, {
    'drizzle-orm': 'npm:drizzle-orm@0.44.5',
    'drizzle-orm/': 'npm:/drizzle-orm@0.44.5/',
    postgres: 'npm:postgres@3.4.7',
  });
});

Deno.test(
  'deno-drizzle migrator builds from a public pinned Node image and locked drizzle-kit',
  async () => {
    const dockerfile = await Deno.readTextFile(join(root, 'toolchain', 'Dockerfile'));

    const compose = parse(await Deno.readTextFile(join(root, 'compose.yaml'))) as {
      services: Record<string, ComposeService & { build?: { context?: string } }>;
    };

    const lock = JSON.parse(
      await Deno.readTextFile(join(root, 'toolchain', 'package-lock.json')),
    ) as {
      packages: Record<string, { version?: string }>;
    };

    assertEquals(
      dockerfile.split('\n').find((line) => line.startsWith('FROM ')),
      'FROM node:22.20.0-alpine@sha256:dbcedd8aeab47fbc0f4dd4bffa55b7c3c729a707875968d467aaaea42d6225af',
    );

    assertEquals(dockerfile.includes('npm ci'), true);
    assertEquals(compose.services.migrator?.build?.context, './toolchain');
    /* eslint-disable-next-line no-template-curly-in-string */
    assertEquals(compose.services.migrator?.image, '${ACE_NAMESPACE}-migrator:local');
    assertEquals(lock.packages['node_modules/drizzle-kit']?.version, '0.31.4');
    assertEquals(lock.packages['node_modules/drizzle-orm']?.version, '0.44.5');
  },
);
