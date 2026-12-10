import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import {
  createMultiRepositoryProject,
  envelope,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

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
