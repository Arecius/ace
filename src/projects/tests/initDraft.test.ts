/* eslint-disable no-template-curly-in-string -- Compose interpolation (${NAME}) is what these tests read and write */
import { assertEquals } from '@std/assert';
import { parse } from '@std/yaml';
import {
  environmentCandidates,
  pickComposeFiles,
  plainVolumeNames,
  readCompose,
  readPort,
} from '@/projects/lib/composeFile.ts';
import { draftManifest, type DraftInput, projectIdOf } from '@/projects/lib/initDraft.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';

const shopCompose = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "8080:80"
    env_file: .env.web
  db:
    image: postgres:16-alpine
    container_name: shop-db
    ports:
      - target: 5432
        published: 5432
    volumes:
      - pgdata:/var/lib/postgresql/data
  worker:
    image: busybox
    profiles: [jobs]
volumes:
  pgdata:
  shared:
    external: true
`;

function input(texts: Record<string, string>, overrides: Partial<DraftInput> = {}): DraftInput {
  const files = Object.keys(texts);
  const contents = readCompose(files.map((file) => ({ file, parsed: parse(texts[file]) })));

  if (!contents) {
    throw new Error('the Compose text of the test does not parse');
  }

  return {
    folderName: 'shop',
    composeFiles: files,
    ignoredComposeFiles: [],
    texts,
    contents,
    inRepository: true,
    unignored: [],
    ...overrides,
  };
}

Deno.test('projectIdOf makes a folder name a valid project id', () => {
  assertEquals(projectIdOf('shop'), 'shop');
  assertEquals(projectIdOf('My Shop_API'), 'my-shop-api');
  assertEquals(projectIdOf('2024--Shop!!'), 'shop');
  assertEquals(projectIdOf('123'), 'project');
  assertEquals(projectIdOf(`a${'b'.repeat(50)}`), `a${'b'.repeat(39)}`);
  assertEquals(projectIdOf('shop-------------------------------------x'), 'shop');
});

Deno.test('pickComposeFiles takes the first name Compose looks for and its override', () => {
  assertEquals(pickComposeFiles(['docker-compose.yml', 'compose.yaml', 'compose.override.yaml']), {
    files: ['compose.yaml', 'compose.override.yaml'],
    ignored: ['docker-compose.yml'],
  });

  assertEquals(pickComposeFiles(['docker-compose.yml', 'docker-compose.override.yml']), {
    files: ['docker-compose.yml', 'docker-compose.override.yml'],
    ignored: [],
  });

  assertEquals(pickComposeFiles(['Dockerfile']), { files: [], ignored: [] });
});

Deno.test('readPort reads both forms, variables and protocols, and refuses ranges', () => {
  const short = (written: string) => readPort('compose.yaml', 'web', written);

  assertEquals(short('127.0.0.1:${WEB_PORT:-3000}:3000/udp'), {
    file: 'compose.yaml',
    service: 'web',
    target: 3000,
    protocol: 'udp',
    hostIp: '127.0.0.1',
    published: { variable: 'WEB_PORT', fallback: 3000, text: '${WEB_PORT:-3000}' },
    form: { short: '127.0.0.1:${WEB_PORT:-3000}:3000/udp' },
  });

  assertEquals(short('[::1]:8080:80')?.hostIp, '[::1]');
  assertEquals(short('8080:80')?.published, { port: 8080 });
  assertEquals(short('$PORT:80')?.published, { variable: 'PORT', fallback: null, text: '$PORT' });
  assertEquals(short('80')?.published, null);
  assertEquals(readPort('compose.yaml', 'web', 80)?.target, 80);
  assertEquals(short('8000-8010:8000-8010'), null);
  assertEquals(short('8000-8010:80'), null);
  assertEquals(short('80/sctp'), null);

  assertEquals(readPort('compose.yaml', 'db', { target: 5432, published: '5432' }), {
    file: 'compose.yaml',
    service: 'db',
    target: 5432,
    protocol: 'tcp',
    hostIp: null,
    published: { port: 5432 },
    form: { long: { published: '5432', hostIp: null } },
  });
});

Deno.test('readCompose merges files, with or without services, and refuses a non-mapping', () => {
  const contents = readCompose([
    { file: 'compose.yaml', parsed: parse('services:\n  web:\n    ports: ["8080:80"]\n') },
    {
      file: 'compose.override.yaml',
      parsed: parse('services:\n  web:\n    ports: ["9229:9229"]\n    profiles: [debug]\n'),
    },
  ]);

  assertEquals(
    contents?.services.map(({ name, profiles, ports }) => ({
      name,
      profiles,
      files: ports.map(({ file }) => file),
    })),
    [{ name: 'web', profiles: ['debug'], files: ['compose.yaml', 'compose.override.yaml'] }],
  );

  assertEquals(readCompose([{ file: 'compose.yaml', parsed: 'text' }]), null);
  assertEquals(readCompose([{ file: 'compose.yaml', parsed: { services: ['web'] } }]), null);

  assertEquals(readCompose([{ file: 'compose.yaml', parsed: { version: '3' } }]), {
    services: [],
    volumes: [],
    includes: false,
  });
});

Deno.test('draftManifest writes the ace.yaml of a Git project and the edits it needs', () => {
  const draft = draftManifest(input({ 'compose.yaml': shopCompose }));

  assertEquals(
    draft.text,
    `schemaVersion: 1
project:
  id: shop
compose:
  files: [compose.yaml]
defaults:
  services: [web, db]
  endpoint: web
resources:
  volumes:
    pgdata: { scope: workspace }
    shared: { scope: external }
ports:
  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 8080 }
  db: { service: db, target: 5432, variable: ACE_PORT_DB, preferred: 5432 }
endpoints:
  web: { service: web, port: web }
`,
  );

  assertEquals(ManifestSchema.parse(parse(draft.text)), ManifestSchema.parse(draft.manifest));
  assertEquals(validateReferences(ManifestSchema.parse(parse(draft.text))), []);

  assertEquals(draft.edits, [
    {
      file: 'compose.yaml',
      service: 'web',
      reason: 'port',
      line: 5,
      old: '      - "8080:80"',
      new: '      - "127.0.0.1:${ACE_PORT_WEB:-8080}:80"',
    },
    {
      file: 'compose.yaml',
      service: 'db',
      line: 9,
      old: '    container_name: shop-db',
      new: null,
      reason: 'container_name',
    },
    {
      file: 'compose.yaml',
      service: 'db',
      reason: 'port',
      line: 12,
      old: '        published: 5432',
      new: "        published: '${ACE_PORT_DB:-5432}'\n        host_ip: 127.0.0.1",
    },
  ]);

  assertEquals(draft.volumes, [
    { name: 'pgdata', scope: 'workspace', seeded: false },
    { name: 'shared', scope: 'external', seeded: false },
  ]);

  assertEquals(draft.notes, [
    { id: 'init_services_with_profiles', services: ['worker'] },
    { id: 'init_volumes_not_seeded', volumes: ['pgdata'] },
    { id: 'init_commit_needed', files: ['compose.yaml'] },
  ]);
});

Deno.test(
  'draftManifest seeds the volumes chosen, never an external one, and then says nothing',
  () => {
    const compose = `services:
  db:
    image: postgres:16-alpine
volumes:
  pgdata:
  cache:
  shared:
    external: true
`;

    const seeded = (seed: DraftInput['seed']) => {
      const draft = draftManifest(input({ 'compose.yaml': compose }, { seed }));

      return {
        volumes: (parse(draft.text) as { resources: { volumes: unknown } }).resources.volumes,
        notes: draft.notes,
      };
    };

    const notes = [{ id: 'init_commit_needed', files: ['compose.yaml'] }];
    const copied = { scope: 'workspace', seed: 'default' };
    const empty = { scope: 'workspace' };
    const external = { scope: 'external' };

    assertEquals(seeded('all'), {
      volumes: { pgdata: copied, cache: copied, shared: external },
      notes,
    });

    assertEquals(seeded([]), { volumes: { pgdata: empty, cache: empty, shared: external }, notes });

    assertEquals(seeded(['cache']), {
      volumes: { pgdata: empty, cache: copied, shared: external },
      notes,
    });
  },
);

Deno.test("plainVolumeNames gives the volumes plain docker compose made, or says it can't", () => {
  const source = (file: string, text: string) => ({ file, parsed: parse(text) });
  const files = [source('compose.yaml', 'volumes:\n  pgdata:\n  media: { name: acme-media }\n')];

  const names = (sources: typeof files, projectName?: string) =>
    Object.fromEntries(plainVolumeNames(sources, { folderName: '_Acme.Shop', projectName }));

  assertEquals(names(files), { pgdata: 'acmeshop_pgdata', media: 'acme-media' });
  assertEquals(names(files, 'old'), { pgdata: 'old_pgdata', media: 'acme-media' });

  const named = [...files, source('compose.override.yaml', 'name: acme\n')];

  assertEquals(names(named), { pgdata: 'acme_pgdata', media: 'acme-media' });
  assertEquals(names(named, 'old').pgdata, 'old_pgdata');

  assertEquals(
    names([source('compose.yaml', 'name: ${STACK}\nvolumes:\n  pgdata:\n  media: { name: $M }\n')]),
    { pgdata: null, media: null },
  );
});

Deno.test('draftManifest keeps a port already published through its variable on 127.0.0.1', () => {
  const compose = `services:
  web:
    ports:
      - '127.0.0.1:\${SHOP_WEB_PORT:-3000}:3000'
      - '\${ADMIN_PORT}:8443'
`;

  const draft = draftManifest(input({ 'compose.yaml': compose }));

  assertEquals(draft.manifest.ports, {
    'web-3000': { service: 'web', target: 3000, variable: 'SHOP_WEB_PORT', preferred: 3000 },
    'web-8443': { service: 'web', target: 8443, variable: 'ADMIN_PORT' },
  });

  assertEquals(draft.manifest.endpoints, {
    'web-3000': { service: 'web', port: 'web-3000' },
    'web-8443': { service: 'web', port: 'web-8443', scheme: 'https' },
  });

  assertEquals(draft.manifest.defaults, { services: ['web'] });

  assertEquals(draft.edits, [
    {
      file: 'compose.yaml',
      service: 'web',
      reason: 'port',
      line: 5,
      old: "      - '${ADMIN_PORT}:8443'",
      new: "      - '127.0.0.1:${ADMIN_PORT}:8443'",
    },
  ]);

  assertEquals(draft.notes, [
    { id: 'init_endpoint_unchosen', endpoints: ['web-3000', 'web-8443'] },
    { id: 'init_commit_needed', files: ['compose.yaml'] },
  ]);
});

Deno.test('draftManifest renames a variable Ace refuses and says what it cannot declare', () => {
  const compose = `services:
  cache:
    ports:
      - "\${ACE_CACHE:-6379}:6379"
      - "7000-7005:7000-7005"
      - "6380"
`;

  const draft = draftManifest(input({ 'compose.yaml': compose }, { inRepository: false }));

  assertEquals(draft.manifest.ports, {
    'cache-6379': {
      service: 'cache',
      target: 6379,
      variable: 'ACE_PORT_CACHE_6379',
      preferred: 6379,
    },
    'cache-6380': { service: 'cache', target: 6380, variable: 'ACE_PORT_CACHE_6380' },
  });

  assertEquals(draft.manifest.endpoints, undefined);
  assertEquals(draft.manifest.repositories, undefined);
  assertEquals(draft.manifest.workspaces, undefined);

  assertEquals(
    draft.edits.map((edit) => edit.new),
    [
      '      - "127.0.0.1:${ACE_PORT_CACHE_6379:-6379}:6379"',
      '      - "127.0.0.1:${ACE_PORT_CACHE_6380}:6380"',
    ],
  );

  assertEquals(draft.notes, [
    { id: 'init_port_unsupported', service: 'cache', port: '7000-7005:7000-7005' },
    { id: 'init_repository_missing' },
  ]);
});

Deno.test('draftManifest says what to write when it cannot find the line of a port', () => {
  const compose = `x-web: &web
  ports: ["8080:80"]
services:
  web: *web
`;

  const draft = draftManifest(input({ 'compose.yaml': compose }));

  assertEquals(draft.edits, [
    {
      file: 'compose.yaml',
      service: 'web',
      reason: 'port',
      line: null,
      old: null,
      new: "- '127.0.0.1:${ACE_PORT_WEB:-8080}:80'",
    },
  ]);

  assertEquals(draft.manifest.repositories, undefined);

  assertEquals(draft.notes, [{ id: 'init_commit_needed', files: ['compose.yaml'] }]);
});

Deno.test('draftManifest adds a host_ip and a published line to a long port without them', () => {
  const compose = `services:
  api:
    ports:
      - target: 4000
        host_ip: 0.0.0.0
      - mode: host
        target: 9229
`;

  const draft = draftManifest(input({ 'compose.yaml': compose }));

  assertEquals(draft.edits, [
    {
      file: 'compose.yaml',
      service: 'api',
      reason: 'port',
      line: 4,
      old: '      - target: 4000',
      new: "      - target: 4000\n        published: '${ACE_PORT_API_4000}'",
    },
    {
      file: 'compose.yaml',
      service: 'api',
      reason: 'port',
      line: 5,
      old: '        host_ip: 0.0.0.0',
      new: '        host_ip: 127.0.0.1',
    },
    {
      file: 'compose.yaml',
      service: 'api',
      reason: 'port',
      line: 7,
      old: '        target: 9229',
      new: "        target: 9229\n        published: '${ACE_PORT_API_9229}'\n        host_ip: 127.0.0.1",
    },
  ]);
});

Deno.test('environmentCandidates lists .env and the env files of started services only', () => {
  const contents = readCompose([
    {
      file: 'compose.yaml',
      parsed: parse(`services:
  web:
    env_file: [.env, ./config/web.env, { path: ../outside.env }, /etc/app.env]
  worker:
    env_file: worker.env
    profiles: [jobs]
`),
    },
  ]);

  assertEquals(contents && environmentCandidates(contents), ['.env', 'config/web.env']);
});

Deno.test('draftManifest says which environment files Git does not ignore', () => {
  const compose = 'services:\n  web:\n    image: nginx\n';
  const draft = draftManifest(input({ 'compose.yaml': compose }, { unignored: ['.env', 'a.env'] }));

  assertEquals(draft.notes, [
    { id: 'init_environment_file_unignored', files: ['.env', 'a.env'] },
    { id: 'init_commit_needed', files: ['compose.yaml'] },
  ]);
});
