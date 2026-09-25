import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { succeed } from '@/core/operation.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';

Deno.test(
  'CLI registration and plans emit one envelope and planning leaves state unchanged',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const outputs: string[] = [];
    const requests: ProcessRequest[] = [];

    const runner: ProcessRunner = {
      async run(request) {
        requests.push(request);

        return succeed({
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          stdout: JSON.stringify({ services: { web: { image: 'nginx' } } }),
          stderr: '',
        });
      },
    };

    try {
      const manifestPath = join(root, 'ace.yaml');
      await Deno.writeTextFile(join(root, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
      await Deno.writeTextFile(
        manifestPath,
        [
          'schemaVersion: 1',
          'project: { id: cli-fixture }',
          'compose: { files: [compose.yaml] }',
          'defaults: { services: [web] }',
        ].join('\n'),
      );

      const options = {
        cwd: root,
        environment: {},
        stateDirectory: join(root, 'state'),
        runner,
        stdout: (output: string) => {
          outputs.push(output);
        },
        stderr: () => {},
      };

      const registerExit = await runCli({
        ...options,
        args: ['project', 'register', manifestPath, '--json'],
      });

      assertEquals(registerExit, 0);
      assertEquals(outputs.length, 1);
      assertEquals(requests.length, 0);

      const registration = JSON.parse(outputs.pop()!);
      const { installationId } = registration.result.data;
      const registryPath = join(root, 'state', 'registry.json');
      const before = await Deno.readTextFile(registryPath);

      const planExit = await runCli({
        ...options,
        args: ['plan', 'up', '--project', installationId, '--json'],
      });

      assertEquals(planExit, 0);
      assertEquals(outputs.length, 1);

      const envelope = JSON.parse(outputs.pop()!);
      assertEquals(envelope.operation, 'Stacks.Plan');
      assertEquals(envelope.result.data.runtime, ['web']);
      assertEquals(envelope.result.data.provisional, true);
      assertEquals(requests.length, 1);
      assertEquals(requests[0].argv.slice(-3), ['config', '--format', 'json']);
      assertEquals(await Deno.readTextFile(registryPath), before);
      assertEquals([...Deno.readDirSync(join(root, 'state'))].map((entry) => entry.name).sort(), [
        'locks',
        'registry.backup.json',
        'registry.json',
      ]);

      const invalidExit = await runCli({
        ...options,
        args: ['project', 'list', '--unknown', '--json'],
      });

      assertEquals(invalidExit, 2);
      assertEquals(JSON.parse(outputs.pop()!).result.errors, ['arguments_invalid']);
      assertEquals(requests.length, 1);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'CLI plans missing checked-out definitions without Docker, state, or source mutations',
  async () => {
    const testRoot = '/private/tmp/ace-tests';
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const outputs: string[] = [];
    const requests: ProcessRequest[] = [];

    const runner: ProcessRunner = {
      async run(request) {
        requests.push(request);

        return succeed({
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          truncated: false,
          stdout: JSON.stringify({ services: { web: { image: 'nginx' } } }),
          stderr: '',
        });
      },
    };

    try {
      const manifestPath = join(root, 'ace.yaml');
      const composePath = join(root, 'compose.yaml');
      await Deno.writeTextFile(composePath, 'services:\n  web:\n    image: nginx\n');
      await Deno.writeTextFile(
        manifestPath,
        [
          'schemaVersion: 1',
          'project: { id: missing-definition-fixture }',
          'compose: { files: [compose.yaml] }',
          'defaults: { services: [web] }',
        ].join('\n'),
      );

      const options = {
        cwd: root,
        environment: {},
        stateDirectory: join(root, 'state'),
        runner,
        stdout: (output: string) => {
          outputs.push(output);
        },
        stderr: () => {},
      };

      assertEquals(
        await runCli({
          ...options,
          args: ['project', 'register', manifestPath, '--json'],
        }),
        0,
      );

      const registered = JSON.parse(outputs.pop()!);
      const registryPath = join(root, 'state', 'registry.json');
      const before = await Deno.readTextFile(registryPath);
      await Deno.remove(composePath);

      assertEquals(
        await runCli({
          ...options,
          args: ['plan', 'up', '--project', registered.result.data.installationId, '--json'],
        }),
        0,
      );

      const planned = JSON.parse(outputs.pop()!);
      assertEquals(planned.operation, 'Stacks.Plan');
      assertEquals(planned.result.data.provisional, true);
      assertEquals(planned.result.data.unresolved, [
        { id: 'definition_missing', path: composePath },
      ]);

      assertEquals(requests, []);
      assertEquals(await Deno.readTextFile(registryPath), before);

      const manifest = await Deno.readTextFile(manifestPath);

      assertEquals(manifest.includes('fixture'), true);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
