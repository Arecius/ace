import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import {
  createProcessRunner,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await new Deno.Command('git', { args, cwd }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

Deno.test(
  'explicit setup clones only declared missing remotes and creates declared environment files',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const remoteSource = join(root, 'remote-source');
    const remote = join(root, 'backend.git');
    const project = join(root, 'project');
    const outputs: string[] = [];
    const events: string[] = [];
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

      const options = {
        cwd: project,
        environment: {},
        stateDirectory: join(root, 'state'),
        runner,
        stdout: (output: string) => {
          outputs.push(output);
        },
        stderr: (output: string) => {
          events.push(output);
        },
      };

      const registrationExit = await runCli({
        ...options,
        args: ['project', 'register', 'ace.yaml', '--json'],
      });

      assertEquals(registrationExit, 0, outputs.at(-1));

      const registered = JSON.parse(outputs.pop()!);

      assertEquals(
        await runCli({
          ...options,
          args: ['plan', 'setup', '--project', registered.result.data.installationId, '--json'],
        }),
        0,
      );

      const planned = JSON.parse(outputs.pop()!);
      assertEquals(planned.operation, 'Projects.Setup.Plan');
      assertEquals(planned.result.data.repositories, ['backend']);
      assertEquals(requests, []);

      assertEquals(
        await runCli({
          ...options,
          args: ['setup', '--project', registered.result.data.installationId, '--json'],
        }),
        0,
      );

      const setup = JSON.parse(outputs.pop()!);
      assertEquals(setup.operation, 'Projects.Setup');
      assertEquals(setup.result.data.plan.repositories, ['backend']);
      assertEquals(setup.result.data.cloned, ['backend']);
      assertEquals(setup.result.data.environmentFiles, [join(project, 'backend', '.env')]);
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
        events.some((entry) => JSON.parse(entry).event === 'planned'),
        true,
      );

      await Deno.writeTextFile(join(project, 'backend', '.env'), 'VALUE=user\n');

      assertEquals(
        await runCli({
          ...options,
          args: ['setup', '--project', registered.result.data.installationId, '--json'],
        }),
        0,
      );

      const repeated = JSON.parse(outputs.pop()!);
      assertEquals(repeated.result.data.cloned, []);
      assertEquals(repeated.result.data.environmentFiles, []);
      assertEquals(await Deno.readTextFile(join(project, 'backend', '.env')), 'VALUE=user\n');
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
