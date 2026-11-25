import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { checkIsolation } from '@/stacks/lib/isolation.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { ComposeSchema } from '@/infrastructure/compose-model.ts';
import { composeTail, fakeStack } from './helpers/fake-docker.ts';
import {
  createMultiRepositoryProject,
  envelope,
  runAce,
  withRealGit,
} from './helpers/derived-project.ts';

const multiplePorts = {
  server: { variable: 'ACE_PORT_SERVER', target: 8080 },
  web: { variable: 'ACE_PORT_WEB', target: 80 },
};

const configArgv = (stack: ReturnType<typeof fakeStack>) =>
  stack.requests.find((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'config')?.argv;

Deno.test(
  'the default workspace of a multi-repository project starts with its binds beside the manifest',
  async () => {
    const { base, project } = await createMultiRepositoryProject('layout-default');

    const stack = fakeStack({
      services: ['server', 'web'],
      published: multiplePorts,
      binds: { server: [join(base, 'backend')], web: [join(base, 'frontend')] },
    });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: withRealGit(stack.runner),
    });

    assertEquals(code, 0, stdout);
    assertEquals(configArgv(stack)?.slice(0, 7), [
      'compose',
      '-f',
      join(project, 'compose.yaml'),
      '--project-directory',
      base,
      '--project-name',
      configArgv(stack)?.[6],
    ]);

    // The variable names the folder Compose resolves from, as it does for a named workspace.
    const up = stack.requests.find((r) => composeTail(r.argv)[0] === 'up');

    assertEquals(up?.env.ACE_WORKSPACE_ROOT, base);
    assertEquals(envelope(stdout).result.success, true);
  },
);

Deno.test('a named workspace of the same layout passes with its own binds', async () => {
  const { base, project } = await createMultiRepositoryProject('layout-named');
  const workspace = join(base, 'multi-fixture-workspaces', 'feature');

  const stack = fakeStack({
    services: ['server', 'web'],
    published: multiplePorts,
    binds: { server: [join(workspace, 'backend')], web: [join(workspace, 'frontend')] },
  });

  const { code, stdout } = await runAce({
    args: ['up', '-w', 'feature', '--json'],
    cwd: project,
    runner: withRealGit(stack.runner),
  });

  assertEquals(code, 0, stdout);
});

Deno.test(
  'a bind outside the project directory and every repository is still refused',
  async () => {
    const { base, project } = await createMultiRepositoryProject('layout-outside');
    const outside = join(base, '..', 'derived-layout-outside-elsewhere');

    for (const args of [['up'], ['up', '-w', 'feature']]) {
      const stack = fakeStack({
        services: ['server', 'web'],
        published: multiplePorts,
        binds: { server: [outside] },
      });

      const { code, stdout } = await runAce({
        args: [...args, '--json'],
        cwd: project,
        runner: withRealGit(stack.runner),
      });

      assertEquals(code, 2, args.join(' '));
      assertEquals(
        (envelope(stdout).result as { errors: { id: string; [parameter: string]: unknown }[] })
          .errors,
        [{ id: 'resource_ownership_unknown' }],
        args.join(' '),
      );
    }
  },
);

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml'], projectDirectory: '..' },
  repositories: { app: { path: 'app' } },
  defaults: { services: ['web'] },
  ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } },
});

function isolation(source: string) {
  return checkIsolation({
    manifest,
    projectRoot: '/work/shop',
    composeProject: 'ace-shop-default-abcd1234',
    model: ComposeSchema.parse({
      services: {
        web: {
          image: 'nginx',
          ports: [{ target: 80, published: '20000', host_ip: '127.0.0.1', protocol: 'tcp' }],
          volumes: [{ type: 'bind', source, target: '/mnt' }],
        },
      },
    }),
    reservations: [{ key: 'web', host: '127.0.0.1', port: 20000 }],
  });
}

Deno.test(
  'binds inside the project directory or a repository pass; others are refused',
  async () => {
    assertEquals(await isolation('/work/shop'), []);
    assertEquals(await isolation('/work/shop/app/src'), []);
    assertEquals(await isolation('/work/shop/other'), []);
    assertEquals(await isolation('/work'), ['resource_ownership_unknown']);
    assertEquals(await isolation('/work/shop-sibling'), ['resource_ownership_unknown']);
    assertEquals(await isolation('/etc'), ['resource_ownership_unknown']);
  },
);
