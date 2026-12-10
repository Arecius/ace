import { ComposePassthrough } from '@/docker/operations/composePassthrough.ts';
import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import {
  type ComposeInvocation,
  type ComposeModel,
  ComposeSchema,
  createCompose,
} from '@/docker/docker.ts';
import { FetchWorkspaceEnvironment } from '@/projects/operations/fetchWorkspaceEnvironment.ts';
import type { StackVariant } from '@/stacks/lib/variants.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Prepare } from '@/stacks/operations/prepare.ts';
import { composeTail, outcome } from '../../../tests/helpers/fakeDocker.ts';
import { composeProject, contextOf, tracing } from './fakes.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const online = { name: 'online', set: { CRU_X: '1' } };
const published = { target: 80, published: '20000', host_ip: '127.0.0.1', protocol: 'tcp' };

async function withFolder(run: (folder: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'prepare-' }));

  try {
    await run(folder);
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

// Prepares with a Compose whose rendering gives `model`, and keeps what Compose was handed and
// the log lines.
async function prepare(
  context: DerivedContext,
  model: ComposeModel,
  options: { saveVariant?: boolean; exitCode?: number } = {},
) {
  const { trace, events } = tracing();
  const rendered: string[][] = [];

  const commands: string[][] = [];

  const compose = createCompose({
    signal: new AbortController().signal,
    runner: {
      run({ argv }) {
        const command = composeTail(argv);

        if (command.join(' ') === 'config --format json') {
          rendered.push(argv.slice(0, -command.length));

          return Promise.resolve(
            outcome({ stdout: JSON.stringify(model), exitCode: options.exitCode ?? 0 }),
          );
        }

        assertEquals(command, ['ps']);
        commands.push(argv.slice(0, -command.length));

        return Promise.resolve(outcome());
      },
    },
  });

  async function prefix(invocation: ComposeInvocation) {
    await ComposePassthrough.execute({ compose, invocation, argv: ['ps'] });

    return commands.at(-1)!;
  }

  const run = () =>
    runWithTrace(trace, () =>
      Prepare.execute({ compose, context, saveVariant: options.saveVariant }),
    );

  return { run, rendered, events, prefix };
}

// The identifiers Stacks.Prepare rejects with; none when it prepares.
async function refusalOf(context: DerivedContext, model: ComposeModel): Promise<string[]> {
  try {
    await (await prepare(context, model)).run();

    return [];
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return error.errors.map(({ id }) => id);
  }
}

async function contents(folder: string): Promise<string[]> {
  const names: string[] = [];

  for await (const entry of Deno.readDir(folder)) {
    names.push(entry.name);
  }

  return names.sort();
}

// The project `shop` in `root`: a repository `app` whose objects borrow from `borrowed`, a
// service `web` that binds the repository and publishes its routed port.
async function routedProject(root: string, variant: StackVariant = online) {
  const workspaceRoot = join(root, 'workspace');
  const borrowed = join(root, 'borrowed');

  await Deno.mkdir(join(root, 'app', '.git', 'objects', 'info'), { recursive: true });
  await Deno.mkdir(borrowed);
  await Deno.writeTextFile(join(root, 'app', '.git', 'objects', 'info', 'alternates'), borrowed);

  const ports = { web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB' } };
  const endpoints = { web: { service: 'web', port: 'web', domain: true } };
  const base = contextOf({ repositories: { app: { path: 'app' } }, ports, endpoints });

  const bindings = [{ key: 'web', port: 38080 }];

  const resolved = await FetchWorkspaceEnvironment.execute({
    manifest: base.manifest,
    ports: bindings,
    workspaceName: 'feature',
    composeProject: base.composeProject,
    variantName: variant.name,
  });

  const context = contextOf(
    { repositories: { app: { path: 'app' } }, ports, endpoints },
    {
      project: { ...base.project, root, directory: root },
      projectRoot: root,
      workspaceRoot,
      ports: bindings,
      endpoints: resolved.endpoints,
      variant,
    },
  );

  const model = ComposeSchema.parse({
    services: {
      web: {
        image: 'shop-web',
        ports: [{ target: 3000, published: '38080', host_ip: '127.0.0.1', protocol: 'tcp' }],
        volumes: [{ type: 'bind', source: join(root, 'app'), target: '/app' }],
      },
    },
  });

  return { context, model, workspaceRoot, borrowed };
}

Deno.test(
  'Stacks.Prepare hands Compose the project files and writes the Git mounts, routes and variant',
  () =>
    withFolder(async (root) => {
      const { context, model, workspaceRoot, borrowed } = await routedProject(root);
      const { run, rendered, events, prefix } = await prepare(context, model);

      const invocation = await run();

      assertEquals(rendered, [
        [
          'compose',
          '-f',
          join(root, 'compose.yaml'),
          '--project-directory',
          root,
          '--project-name',
          composeProject,
        ],
      ]);

      assertEquals(await prefix(invocation), [
        'compose',
        '-f',
        join(root, 'compose.yaml'),
        '-f',
        join(workspaceRoot, '.ace', 'git-mounts.json'),
        '-f',
        join(workspaceRoot, '.ace', 'proxy-routes.json'),
        '--project-directory',
        root,
        '--project-name',
        composeProject,
      ]);

      assertEquals(invocation.directory, root);
      assertEquals(invocation.model, model);
      assertEquals(await contents(join(workspaceRoot, '.ace')), [
        'git-mounts.json',
        'proxy-routes.json',
        'variant.json',
      ]);

      assertEquals(
        await Deno.readTextFile(join(workspaceRoot, '.ace', 'git-mounts.json')),
        `${JSON.stringify(
          {
            services: {
              web: {
                volumes: [{ type: 'bind', source: borrowed, target: borrowed, read_only: true }],
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      const routes = JSON.parse(
        await Deno.readTextFile(join(workspaceRoot, '.ace', 'proxy-routes.json')),
      );

      assertEquals(Object.keys(routes.services), ['web']);

      assertEquals(
        await Deno.readTextFile(join(workspaceRoot, '.ace', 'variant.json')),
        `{\n  "stack": "${composeProject}",\n  "variant": "online",\n  "set": {\n    "CRU_X": "1"\n  }\n}\n`,
      );

      assertEquals(events, [
        'Stacks.Prepare started',
        'Docker.FetchComposeModel started',
        'Docker.FetchComposeModel completed',
        'Stacks.Prepare completed',
      ]);
    }),
);

Deno.test('Stacks.Prepare that only looks at the model writes no routes and no variant', () =>
  withFolder(async (root) => {
    const { context, model, workspaceRoot } = await routedProject(root);
    const { run, prefix } = await prepare(context, model, { saveVariant: false });

    const invocation = await run();

    assertEquals(await prefix(invocation), [
      'compose',
      '-f',
      join(root, 'compose.yaml'),
      '-f',
      join(workspaceRoot, '.ace', 'git-mounts.json'),
      '--project-directory',
      root,
      '--project-name',
      composeProject,
    ]);

    assertEquals(await contents(join(workspaceRoot, '.ace')), ['git-mounts.json']);
  }),
);

Deno.test('Stacks.Prepare removes the routes once no endpoint is proxied', () =>
  withFolder(async (root) => {
    const { context, model, workspaceRoot } = await routedProject(root);

    await (await prepare(context, model)).run();

    const { run, prefix } = await prepare({ ...context, endpoints: [] }, model);
    const invocation = await run();

    assertEquals(
      (await prefix(invocation)).includes(join(workspaceRoot, '.ace', 'proxy-routes.json')),
      false,
    );

    assertEquals(await contents(join(workspaceRoot, '.ace')), ['git-mounts.json', 'variant.json']);
  }),
);

Deno.test('Stacks.Prepare refuses a missing definition file before Compose or any write', () =>
  withFolder(async (root) => {
    const { context, model, workspaceRoot } = await routedProject(root);
    const file = join(root, 'compose.local.yaml');
    const missing = { ...context, project: { ...context.project, unresolvedDefinitions: [file] } };
    const { run, rendered, events } = await prepare(missing, model);

    const refusal = await assertRejects(run, Rejection);

    assertEquals(refusal.errors, [{ id: 'definition_missing', file }]);
    assertEquals(rendered, []);
    assertEquals(await Deno.stat(workspaceRoot).catch(() => null), null);
    assertEquals(events, ['Stacks.Prepare started', 'Stacks.Prepare rejected']);
  }),
);

Deno.test(
  'Stacks.Prepare passes what Compose refused of the model through, and writes nothing',
  () =>
    withFolder(async (root) => {
      const { context, model, workspaceRoot } = await routedProject(root);
      const { run } = await prepare(context, model, { exitCode: 15 });

      const refusal = await assertRejects(run, Rejection);

      assertEquals(refusal.errors, [{ id: 'compose_failed' }]);
      assertEquals(refusal.fields, { childExitCode: 15 });
      assertEquals(refusal.details, {
        stderr: '',
        exitCode: 15,
        truncated: false,
        tool: 'docker compose',
      });

      assertEquals(await Deno.stat(workspaceRoot).catch(() => null), null);
    }),
);

Deno.test('Stacks.Prepare writes nothing when the model breaks isolation', () =>
  withFolder(async (root) => {
    const { context, workspaceRoot } = await routedProject(root);

    const model = ComposeSchema.parse({
      services: { web: { image: 'shop-web', container_name: 'shared-web' } },
    });

    assertEquals(await refusalOf(context, model), [
      'compose_feature_unsupported',
      'port_binding_invalid',
    ]);

    assertEquals(await Deno.stat(workspaceRoot).catch(() => null), null);
  }),
);

// ── Isolation refusals ────────────────────────────────────────────────────

// The project `shop` at /work/shop, which publishes `web` on 20000; its workspace folder is real,
// as a model that passes is followed by the writes.
function isolationContext(workspaceRoot: string, manifest: Record<string, unknown> = {}) {
  return contextOf(
    { ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } }, ...manifest },
    {
      composeProject: 'ace-shop-default-abcd1234',
      workspaceName: 'default',
      workspaceRoot,
      ports: [{ key: 'web', port: 20000 }],
    },
  );
}

function isolation(
  workspaceRoot: string,
  services: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return refusalOf(
    isolationContext(workspaceRoot),
    ComposeSchema.parse({
      services: { web: { image: 'nginx', ports: [published], ...services } },
      ...extra,
    }),
  );
}

Deno.test('a clean model has no isolation errors', () =>
  withFolder(async (folder) => {
    assertEquals(await isolation(folder, {}), []);
  }),
);

Deno.test('a fixed container_name is refused', () =>
  withFolder(async (folder) => {
    assertEquals(await isolation(folder, { container_name: 'shared-web' }), [
      'compose_feature_unsupported',
    ]);
  }),
);

Deno.test('host networking and shared namespaces are refused', () =>
  withFolder(async (folder) => {
    for (const sharing of [
      { network_mode: 'host' },
      { network_mode: 'service:db' },
      { pid: 'host' },
      { pid: 'service:db' },
      { ipc: 'service:db' },
    ]) {
      assertEquals(
        await isolation(folder, sharing),
        ['compose_feature_unsupported'],
        JSON.stringify(sharing),
      );
    }
  }),
);

Deno.test('volumes_from is refused', () =>
  withFolder(async (folder) => {
    assertEquals(await isolation(folder, { volumes_from: ['db'] }), [
      'compose_feature_unsupported',
    ]);
  }),
);

Deno.test('an external volume where the manifest says workspace scope is refused', () =>
  withFolder(async (folder) => {
    assertEquals(
      await isolation(folder, {}, { volumes: { records: { name: 'shared', external: true } } }),
      ['resource_scope_invalid'],
    );
  }),
);

Deno.test('a volume or network outside the workspace namespace is refused', () =>
  withFolder(async (folder) => {
    assertEquals(
      await isolation(folder, {}, { volumes: { records: { name: 'shared_records' } } }),
      ['resource_ownership_unknown'],
    );

    assertEquals(await isolation(folder, {}, { networks: { default: { name: 'bridge' } } }), [
      'resource_ownership_unknown',
    ]);

    assertEquals(
      await isolation(
        folder,
        {},
        {
          volumes: { records: { name: 'ace-shop-default-abcd1234_records' } },
          networks: { default: { name: 'ace-shop-default-abcd1234_default' } },
        },
      ),
      [],
    );
  }),
);

// A project directory one level below the top of its checkout, with the repository `app`.
function bind(workspaceRoot: string, source: string) {
  const manifest = {
    compose: { files: ['compose.yaml'], projectDirectory: '..' },
    repositories: { app: { path: 'app' } },
  };

  return refusalOf(
    isolationContext(workspaceRoot, manifest),
    ComposeSchema.parse({
      services: {
        web: {
          image: 'nginx',
          ports: [published],
          volumes: [{ type: 'bind', source, target: '/mnt' }],
        },
      },
    }),
  );
}

Deno.test('binds inside the project directory or a repository pass; others are refused', () =>
  withFolder(async (folder) => {
    assertEquals(await bind(folder, '/work/shop'), []);
    assertEquals(await bind(folder, '/work/shop/app/src'), []);
    assertEquals(await bind(folder, '/work/shop/other'), []);
    assertEquals(await bind(folder, '/work'), ['resource_ownership_unknown']);
    assertEquals(await bind(folder, '/work/shop-sibling'), ['resource_ownership_unknown']);
    assertEquals(await bind(folder, '/etc'), ['resource_ownership_unknown']);
  }),
);

// ── The saved variant ─────────────────────────────────────────────────────

const variantPath = (workspaceRoot: string) => join(workspaceRoot, '.ace', 'variant.json');

// Prepares a stack without repositories or routes whose variant is `variant`.
async function saveVariant(
  workspaceRoot: string,
  variant: StackVariant,
  stack: string = composeProject,
): Promise<void> {
  const context = contextOf({}, { workspaceRoot, composeProject: stack, variant });

  await (
    await prepare(context, ComposeSchema.parse({ services: { web: { image: 'nginx' } } }))
  ).run();
}

// Gives the file a modification time that a later write would show.
async function backdate(file: string): Promise<number> {
  const past = new Date('2020-01-01T00:00:00Z');

  await Deno.utime(file, past, past);

  return (await Deno.stat(file)).mtime?.getTime() ?? 0;
}

Deno.test('Stacks.Prepare leaves the variant file alone when it already says the same', () =>
  withFolder(async (workspaceRoot) => {
    await saveVariant(workspaceRoot, online);

    const before = await backdate(variantPath(workspaceRoot));

    await saveVariant(workspaceRoot, online);

    assertEquals((await Deno.stat(variantPath(workspaceRoot))).mtime?.getTime(), before);
  }),
);

Deno.test(
  'Stacks.Prepare rewrites the variant file when the variant, the stack or the content differs',
  () =>
    withFolder(async (workspaceRoot) => {
      await saveVariant(workspaceRoot, online);

      const before = await backdate(variantPath(workspaceRoot));
      const other = { name: null, set: { CRU_X: '2' } };

      await saveVariant(workspaceRoot, other);

      assertEquals(
        await Deno.readTextFile(variantPath(workspaceRoot)),
        `{\n  "stack": "${composeProject}",\n  "variant": null,\n  "set": {\n    "CRU_X": "2"\n  }\n}\n`,
      );

      assertEquals((await Deno.stat(variantPath(workspaceRoot))).mtime?.getTime() !== before, true);

      const changed = await backdate(variantPath(workspaceRoot));

      await saveVariant(workspaceRoot, other, 'ace-shop-other-11111111');

      assertEquals(
        await Deno.readTextFile(variantPath(workspaceRoot)),
        `{\n  "stack": "ace-shop-other-11111111",\n  "variant": null,\n  "set": {\n    "CRU_X": "2"\n  }\n}\n`,
      );

      assertEquals(
        (await Deno.stat(variantPath(workspaceRoot))).mtime?.getTime() !== changed,
        true,
      );

      await Deno.writeTextFile(variantPath(workspaceRoot), 'not json');
      await saveVariant(workspaceRoot, other);

      assertEquals(
        await Deno.readTextFile(variantPath(workspaceRoot)),
        `{\n  "stack": "${composeProject}",\n  "variant": null,\n  "set": {\n    "CRU_X": "2"\n  }\n}\n`,
      );
    }),
);

Deno.test('Stacks.Prepare leaves no variant file for a stack without a variant', () =>
  withFolder(async (workspaceRoot) => {
    await saveVariant(workspaceRoot, { name: null, set: {} });

    assertEquals(await Deno.stat(variantPath(workspaceRoot)).catch(() => null), null);

    await saveVariant(workspaceRoot, online);
    await saveVariant(workspaceRoot, { name: null, set: {} });

    assertEquals(await Deno.stat(variantPath(workspaceRoot)).catch(() => null), null);
  }),
);
