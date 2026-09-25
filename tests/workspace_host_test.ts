import { assertEquals } from '@std/assert';
import { succeed } from '@/core/operation.ts';
import { createHostInspector } from '@/infrastructure/workspace-host.ts';

Deno.test(
  'host inspection includes stopped container bindings and rejects remote source hosts',
  async () => {
    const commands: string[][] = [];

    const docker = {
      daemon: () => Promise.resolve(succeed('daemon-fixture')),
      inspect: () => Promise.resolve(succeed(null)),
      command: (argv: string[]) => {
        commands.push(argv);
        let stdout = '';

        if (argv[0] === 'context') {
          stdout = JSON.stringify([{ Endpoints: { docker: { Host: 'ssh://remote' } } }]);
        } else if (argv[0] === 'ps') {
          stdout = 'abcdef123456\n';
        } else {
          stdout = JSON.stringify({
            '80/tcp': [{ HostPort: '18080' }],
            '53/udp': [{ HostPort: '2053' }],
          });
        }

        return Promise.resolve(
          succeed({
            exitCode: 0,
            signal: null,
            timedOut: false,
            cancelled: false,
            stdout,
            stderr: '',
            truncated: false,
          }),
        );
      },
    };

    const result = await createHostInspector(docker, {})();
    assertEquals(
      result,
      succeed({
        daemonId: 'daemon-fixture',
        local: false,
        bindings: [
          { port: 18080, protocol: 'tcp' as const },
          { port: 2053, protocol: 'udp' as const },
        ],
      }),
    );

    assertEquals(commands[1], ['ps', '--all', '--quiet', '--no-trunc']);
  },
);

Deno.test('docker context inspect failure carries stderr and exit code', async () => {
  const docker = {
    daemon: () => Promise.resolve(succeed('daemon-fixture')),
    inspect: () => Promise.resolve(succeed(null)),
    command: (argv: string[]) => {
      if (argv[0] === 'context') {
        return Promise.resolve(
          succeed({
            exitCode: 1,
            signal: null,
            timedOut: false,
            cancelled: false,
            stdout: '',
            stderr: 'context "x" does not exist',
            truncated: false,
          }),
        );
      }

      return Promise.resolve(
        succeed({
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          stdout: 'abcdef123456\n',
          stderr: '',
          truncated: false,
        }),
      );
    },
  };

  const result = await createHostInspector(docker, {})();

  assertEquals(result, {
    success: false,
    errors: ['docker_context_invalid'],
    details: { stderr: 'context "x" does not exist', exitCode: 1, truncated: false },
  });
});

Deno.test('docker context stderr is truncated to max length', async () => {
  const oversized = 'x'.repeat(5000);

  const docker = {
    daemon: () => Promise.resolve(succeed('daemon-fixture')),
    inspect: () => Promise.resolve(succeed(null)),
    command: (argv: string[]) => {
      if (argv[0] === 'context') {
        return Promise.resolve(
          succeed({
            exitCode: 1,
            signal: null,
            timedOut: false,
            cancelled: false,
            stdout: '',
            stderr: oversized,
            truncated: false,
          }),
        );
      }

      return Promise.resolve(
        succeed({
          exitCode: 0,
          signal: null,
          timedOut: false,
          cancelled: false,
          stdout: 'abcdef123456\n',
          stderr: '',
          truncated: false,
        }),
      );
    },
  };

  const result = await createHostInspector(docker, {})();

  assertEquals(result, {
    success: false,
    errors: ['docker_context_invalid'],
    details: { stderr: 'x'.repeat(2000), exitCode: 1, truncated: true },
  });
});
