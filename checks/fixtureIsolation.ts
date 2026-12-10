import { assert, assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join, resolve } from '@std/path';
import { parse } from '@std/yaml';
import { isolationOf } from '@/stacks/queries/isolationOf.ts';
import { attempt } from '@/cli/attempt.ts';
import { ComposeSchema } from '@/docker/lib/composeModel.ts';
import { Load } from '@/projects/operations/load.ts';

const fixtures = join(dirname(dirname(fromFileUrl(import.meta.url))), 'fixtures');
const composeProject = 'ace-fixture-default-abcd1234';

type RawService = {
  image?: string;
  build?: unknown;
  ports?: string[];
  volumes?: string[];
};

async function manifestFolders(): Promise<string[]> {
  const found: string[] = [];

  for await (const entry of Deno.readDir(fixtures)) {
    if (entry.isDirectory) {
      for await (const inner of Deno.readDir(join(fixtures, entry.name))) {
        if (inner.isDirectory) {
          found.push(join(fixtures, entry.name, inner.name));
        }
      }

      found.push(join(fixtures, entry.name));
    }
  }

  const withManifest: string[] = [];

  for (const folder of found) {
    if (
      await Deno.stat(join(folder, 'ace.yaml')).then(
        () => true,
        () => false,
      )
    ) {
      withManifest.push(folder);
    }
  }

  return withManifest.sort();
}

// What `docker compose config` would hand Ace, built from the fixture's Compose file without
// Docker: variables substituted the way Ace sets them, relative bind sources made absolute against
// the project directory, named volumes and the default network named after the Compose project.
function model(
  raw: { services: Record<string, RawService>; volumes?: Record<string, unknown> },
  root: string,
  variables: Record<string, string>,
) {
  const substitute = (text: string) =>
    text.replace(/\$\{([A-Z_]+)\}/g, (_, name: string) => variables[name] ?? '');

  return ComposeSchema.parse({
    services: Object.fromEntries(
      Object.entries(raw.services).map(([name, service]) => [
        name,
        {
          image: service.image ? substitute(service.image) : undefined,
          build: service.build,
          ports: (service.ports ?? []).map((entry) => {
            const [host, published, target] = substitute(entry).split(':');

            return { host_ip: host, published, target: Number(target), protocol: 'tcp' };
          }),
          volumes: (service.volumes ?? []).map((entry) => {
            const [source, target] = entry.split(':');
            const bind = /^[./~]/.test(source);

            return bind
              ? { type: 'bind', source: resolve(root, source), target }
              : { type: 'volume', source, target };
          }),
        },
      ]),
    ),
    volumes: Object.fromEntries(
      Object.keys(raw.volumes ?? {}).map((key) => [key, { name: `${composeProject}_${key}` }]),
    ),
    networks: { default: { name: `${composeProject}_default` } },
  });
}

Deno.test('every fixture with a manifest passes the isolation check', async () => {
  const folders = await manifestFolders();

  // image-only, deno-monorepo, deno-drizzle and multiple-repositories/definition: a fixture added
  // later is checked too.
  assert(folders.length >= 4, folders.join('\n'));

  for (const folder of folders) {
    const loaded = await attempt(null, () =>
      Load.execute({ manifestFile: join(folder, 'ace.yaml') }),
    );

    assert(loaded.success, folder);

    const { manifest, root, directory } = loaded.data;

    const reservations = Object.entries(manifest.ports).map(([key], index) => ({
      key,
      host: '127.0.0.1',
      port: 20000 + index,
    }));

    const variables: Record<string, string> = { ACE_NAMESPACE: composeProject };

    for (const [index, [, port]] of Object.entries(manifest.ports).entries()) {
      if (port.variable) {
        variables[port.variable] = String(20000 + index);
      }
    }

    const raw = parse(await Deno.readTextFile(join(directory, manifest.compose.files[0]))) as {
      services: Record<string, RawService>;
      volumes?: Record<string, unknown>;
    };

    const repositoryRoots = Object.values(manifest.repositories).map(({ path }) =>
      resolve(root, path),
    );

    assertEquals(
      await isolationOf({
        manifest,
        bindRoots: [root, ...repositoryRoots],
        composeProject,
        model: model(raw, root, variables),
        reservations,
      }),
      [],
      folder,
    );
  }
});

Deno.test('a fixture without a repository declares no bind mount', async () => {
  for (const folder of await manifestFolders()) {
    const loaded = await attempt(null, () =>
      Load.execute({ manifestFile: join(folder, 'ace.yaml') }),
    );

    assert(loaded.success, folder);

    if (Object.keys(loaded.data.manifest.repositories).length === 0) {
      const raw = parse(
        await Deno.readTextFile(join(loaded.data.directory, loaded.data.manifest.compose.files[0])),
      ) as { services: Record<string, RawService> };

      const binds = Object.values(raw.services).flatMap((service) =>
        (service.volumes ?? []).filter((entry) => /^[./~]/.test(entry.split(':')[0])),
      );

      assertEquals(binds, [], folder);
    }
  }
});
