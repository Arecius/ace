import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { planSetup, setup } from './helpers/setup.ts';
import { testRoot } from './helpers/testRoot.ts';

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await new Deno.Command('git', { args, cwd }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

Deno.test(
  'setup clones only declared missing remotes and creates declared environment files',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const remoteSource = join(root, 'remote-source');
    const remote = join(root, 'backend.git');
    const project = join(root, 'project');
    const requests: ProcessRequest[] = [];
    const process = createProcessRunner();

    const runner: ProcessRunner = {
      async run(request) {
        requests.push(request);

        return process.run(request);
      },
    };

    try {
      await Deno.mkdir(remoteSource);
      await Deno.writeTextFile(join(remoteSource, '.env.example'), 'VALUE=fixture\n');
      await git(remoteSource, ['init', '--initial-branch=main']);
      await git(remoteSource, ['config', 'user.email', 'fixture@example.test']);
      await git(remoteSource, ['config', 'user.name', 'Fixture']);
      await git(remoteSource, ['add', '.']);
      await git(remoteSource, ['commit', '-m', 'fixture']);
      await git(root, ['clone', '--bare', remoteSource, remote]);

      await Deno.mkdir(project);
      await Deno.writeTextFile(
        join(project, 'compose.yaml'),
        'services:\n  web:\n    image: nginx\n',
      );

      await Deno.writeTextFile(
        join(project, 'ace.yaml'),
        [
          'schemaVersion: 1',
          'project: { id: setup-fixture }',
          'compose: { files: [compose.yaml] }',
          'repositories:',
          '  backend:',
          '    path: backend',
          `    remote: ${remote}`,
          '    environmentFiles: [{ source: .env.example, destination: .env, workspaceSource: primary }]',
          'defaults: { services: [web] }',
        ].join('\n'),
      );

      const planned = await planSetup(project);
      assert(planned.result.success);
      assertEquals(planned.events.at(-1)?.operation, 'Projects.Setup.Plan');
      assertEquals((planned.result.data as { repositories: string[] }).repositories, ['backend']);
      assertEquals(requests, []);

      const done = await setup(project, runner);
      assert(done.result.success, JSON.stringify(done.result));

      const data = done.result.data as {
        plan: { repositories: string[] };
        cloned: string[];
        environmentFiles: string[];
      };

      assertEquals(done.events.at(-1)?.operation, 'Projects.Setup');
      assertEquals(data.plan.repositories, ['backend']);
      assertEquals(data.cloned, ['backend']);
      assertEquals(data.environmentFiles, [join(project, 'backend', '.env')]);
      assertEquals(await Deno.readTextFile(join(project, 'backend', '.env')), 'VALUE=fixture\n');

      const cloneRequests = requests.filter(
        (request) => request.executable === 'git' && request.argv[0] === 'clone',
      );

      assertEquals(
        cloneRequests.map((request) => request.argv),
        [['clone', '--', remote, join(project, 'backend')]],
      );

      assert(requests.every((request) => request.executable === 'git'));
      assertEquals(
        done.events.some((entry) => entry.event === 'planned'),
        true,
      );

      await Deno.writeTextFile(join(project, 'backend', '.env'), 'VALUE=user\n');

      const repeated = await setup(project, runner);
      assert(repeated.result.success);
      assertEquals(repeated.result.data, {
        plan: { repositories: [], environmentFiles: [] },
        cloned: [],
        environmentFiles: [],
      });

      assertEquals(await Deno.readTextFile(join(project, 'backend', '.env')), 'VALUE=user\n');
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
