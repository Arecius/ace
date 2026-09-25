import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import {
  createProcessRunner,
  type ProcessOutcome,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { createState } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createHostInspector } from '@/infrastructure/workspace-host.ts';
import { loadProject } from '@/projects/load.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { createCreate } from '@/workspaces/operations/create.ts';

function captured(stdout: string, truncated = false): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr: '',
    truncated,
  };
}

const portBindings = {
  '80/tcp': [{ HostPort: '18080' }],
  '53/udp': [{ HostPort: '2053' }],
  '443/tcp': null,
};

Deno.test('review: Docker port projection survives full inspection exceeding 64 KiB', async () => {
  const commands: string[][] = [];

  const full = JSON.stringify([
    { Config: { Env: [`LARGE=${'x'.repeat(70000)}`] }, HostConfig: { PortBindings: portBindings } },
    { HostConfig: { PortBindings: null } },
  ]);

  assertEquals(new TextEncoder().encode(full).length > 65536, true);

  const runner: ProcessRunner = {
    run: ({ argv }) => {
      commands.push(argv);
      let output: ProcessOutcome;

      if (argv[0] === 'info') {
        output = captured('daemon-fixture\n');
      } else if (argv[0] === 'ps') {
        output = captured('abcdef123456\nabcdef654321\n');
      } else if (argv.includes('--format')) {
        output = captured(`${JSON.stringify(portBindings)}\nnull\n`);
      } else {
        output = captured(full.slice(-65536), true);
      }

      return Promise.resolve(succeed(output));
    },
  };

  const docker = createDocker({ runner, signal: new AbortController().signal });
  const result = await createHostInspector(docker, { DOCKER_HOST: 'unix:///fixture.sock' })();
  assertEquals(
    result,
    succeed({
      daemonId: 'daemon-fixture',
      local: true,
      bindings: [
        { port: 18080, protocol: 'tcp' as const },
        { port: 2053, protocol: 'udp' as const },
      ],
    }),
  );

  assertEquals(commands[2], [
    'container',
    'inspect',
    '--format',
    '{{json .HostConfig.PortBindings}}',
    'abcdef123456',
    'abcdef654321',
  ]);
});

for (const truncatedCommand of ['context', 'info', 'ps', 'container']) {
  Deno.test(`review: Docker rejects parseable truncated ${truncatedCommand} output`, async () => {
    const runner: ProcessRunner = {
      run: ({ argv }) => {
        let stdout: string;

        if (argv[0] === 'context') {
          stdout = JSON.stringify([{ Endpoints: { docker: { Host: 'unix:///fixture.sock' } } }]);
        } else if (argv[0] === 'info') {
          stdout = 'daemon-fixture\n';
        } else if (argv[0] === 'ps') {
          stdout = 'abcdef123456\n';
        } else {
          stdout = argv.includes('--format')
            ? JSON.stringify(portBindings)
            : JSON.stringify([{ HostConfig: { PortBindings: portBindings } }]);
        }

        return Promise.resolve(succeed(captured(stdout, argv[0] === truncatedCommand)));
      },
    };

    const docker = createDocker({ runner, signal: new AbortController().signal });
    assertEquals(await createHostInspector(docker, {})(), fail('docker_output_invalid'));
  });
}

Deno.test('review: generic Docker inspection rejects parseable truncated JSON', async () => {
  const runner: ProcessRunner = {
    run: () => Promise.resolve(succeed(captured('[{"Id":"abcdef123456"}]', true))),
  };

  const docker = createDocker({ runner, signal: new AbortController().signal });

  assertEquals(await docker.inspect('container', 'abcdef123456'), fail('docker_output_invalid'));
});

async function symlink(target: string, path: string): Promise<void> {
  const result = await new Deno.Command('/bin/ln', {
    args: ['-s', target, path],
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  assertEquals(result.code, 0);
}

async function withWorkspaceFixture(
  run: (fixture: Awaited<ReturnType<typeof workspaceFixture>>) => Promise<void>,
): Promise<void> {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });
  const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests', prefix: 'p2-review-' });

  try {
    await run(await workspaceFixture(directory));
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function workspaceFixture(directory: string) {
  const primary = join(directory, 'primary');
  await Deno.mkdir(primary);
  await Deno.writeTextFile(
    join(primary, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: review-fixture }',
      'compose: { files: [compose.yaml], environmentFiles: [definition.env] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(join(primary, 'definition.env'), 'FIXTURE=value\n');

  const state = createState(join(directory, 'state'));

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };

  const registered = await createRegister({ state, trace }).execute({
    manifestPath: join(primary, 'ace.yaml'),
  });

  const loaded = await loadProject(join(primary, 'ace.yaml'));
  assertEquals(registered.success, true);
  assertEquals(loaded.success, true);

  if (!registered.success || !loaded.success) {
    throw new Error('fixture registration failed');
  }

  const source = createSourceMaterializer({
    state,
    trace,
    runner: createProcessRunner(),
    signal: new AbortController().signal,
  });

  const Create = createCreate({
    state,
    trace,
    source,
    inspectHost: () => Promise.resolve(succeed({ daemonId: 'fixture', local: true, bindings: [] })),
    normalize: () =>
      Promise.resolve(succeed(ComposeSchema.parse({ services: { web: { image: 'nginx' } } }))),
    available: () => Promise.resolve(true),
  });

  const registry = await state.read();
  assertEquals(registry.success, true);

  if (!registry.success) {
    throw new Error('fixture registry failed');
  }

  const input = {
    installation: registry.data.installations[registered.data.installationId],
    project: loaded.data,
    name: 'feature',
    root: join(directory, 'workspace'),
  };

  return { directory, state, Create, input };
}

Deno.test('review: creation persists a canonical root through a symlink parent', async () => {
  await withWorkspaceFixture(async ({ directory, state, Create, input }) => {
    const target = join(directory, 'target-a');
    const link = join(directory, 'link');
    await Deno.mkdir(target);
    await symlink(target, link);

    const created = await Create.execute({ ...input, root: join(link, 'workspace') });
    assertEquals(created.success, true);

    if (!created.success) {
      return;
    }

    const registry = await state.read();
    assertEquals(registry.success, true);
    assertEquals(created.data.root, await Deno.realPath(join(target, 'workspace')));

    if (registry.success) {
      assertEquals(registry.data.workspaces[created.data.id].root, created.data.root);

      const targetB = join(directory, 'target-b');
      await Deno.mkdir(targetB);
      await Deno.remove(link);
      await symlink(targetB, link);

      const expanded = await Create.execute({
        ...input,
        root: registry.data.workspaces[created.data.id].root,
        expand: true,
      });

      assertEquals(expanded.success, true);

      if (expanded.success) {
        assertEquals(expanded.data.root, join(target, 'workspace'));
      }

      assertEquals(Array.from(Deno.readDirSync(targetB)), []);
    }
  });
});

Deno.test(
  'review: expansion rejects a retargeted creation alias without writing into B',
  async () => {
    await withWorkspaceFixture(async ({ directory, state, Create, input }) => {
      const targetA = join(directory, 'target-a');
      const targetB = join(directory, 'target-b');
      const link = join(directory, 'link');
      await Deno.mkdir(targetA);
      await Deno.mkdir(targetB);
      await symlink(targetA, link);
      const aliased = { ...input, root: join(link, 'workspace') };
      const created = await Create.execute(aliased);
      assertEquals(created.success, true);
      const before = await state.read();
      await Deno.remove(link);
      await symlink(targetB, link);

      const expanded = await Create.execute({ ...aliased, expand: true });
      assertEquals(expanded.errors, ['workspace_root_invalid']);
      assertEquals(await state.read(), before);
      assertEquals(Array.from(Deno.readDirSync(targetB)), []);
    });
  },
);

Deno.test('review: expansion rejects replacement of the stored root by a symlink', async () => {
  await withWorkspaceFixture(async ({ directory, state, Create, input }) => {
    const created = await Create.execute(input);
    assertEquals(created.success, true);
    const before = await state.read();
    const foreign = join(directory, 'foreign');
    await Deno.mkdir(foreign);
    await Deno.rename(input.root, join(directory, 'original'));
    await symlink(foreign, input.root);

    const expanded = await Create.execute({ ...input, expand: true });
    assertEquals(expanded.errors, ['workspace_root_invalid']);
    assertEquals(await state.read(), before);
    assertEquals(Array.from(Deno.readDirSync(foreign)), []);
  });
});

for (const missing of ['.ace/workspace.json', 'ace.yaml', 'compose.yaml', 'definition.env']) {
  Deno.test(`review: expansion never recreates missing owned ${missing}`, async () => {
    await withWorkspaceFixture(async ({ state, Create, input }) => {
      const created = await Create.execute(input);
      assertEquals(created.success, true);
      const before = await state.read();
      const path = join(input.root, missing);
      await Deno.remove(path);

      const expanded = await Create.execute({ ...input, expand: true });
      assertEquals(expanded.errors, [
        missing === '.ace/workspace.json' ? 'workspace_root_invalid' : 'definition_changed',
      ]);

      assertEquals(await state.read(), before);
      await assertRejects(() => Deno.lstat(path), Deno.errors.NotFound);
    });
  });
}

Deno.test('review: default workspace expansion rejects a root replaced by a symlink', async () => {
  await withWorkspaceFixture(async ({ directory, state, Create, input }) => {
    const primary = join(directory, 'primary');

    const created = await Create.execute({ ...input, name: 'default', root: primary });
    assertEquals(created.success, true);

    if (!created.success) {
      throw new Error('fixture creation failed');
    }

    const before = await state.read();
    assertEquals(before.success, true);

    const siblingDir = join(directory, 'sibling');
    await Deno.mkdir(siblingDir);

    const originalRoot = created.data.root;
    await Deno.rename(originalRoot, join(directory, 'original'));

    await symlink(siblingDir, originalRoot);

    const expanded = await Create.execute({
      ...input,
      name: 'default',
      root: originalRoot,
      expand: true,
    });

    assertEquals(expanded.errors, ['workspace_root_invalid']);
    assertEquals(await state.read(), before);
    assertEquals(Array.from(Deno.readDirSync(siblingDir)), []);
  });
});
