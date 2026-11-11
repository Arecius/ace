import { assertEquals } from '@std/assert';
import { succeed } from '@/core/operation.ts';
import { composeProjectOf, composeTail, fakeStack, outcome } from './helpers/fake-docker.ts';
import { createProject, runAce } from './helpers/derived-project.ts';

const cases = [
  ['healthy', false],
  ['no healthcheck', false],
  ['disabled healthcheck', false],
  ['unhealthy', true],
  ['wrong project', true],
  ['oneoff container', true],
  ['throwing inspect', true],
  ['throwing image inspect', true],
  ['throwing hash', true],
  ['truncated hash', true],
  ['duplicate hash', true],
  ['unreadable image', true],
  ['starting', true],
  ['stopped', true],
  ['missing container', true],
  ['image mismatch', true],
  ['hash mismatch', true],
  ['hash command failure', true],
  ['inspect failure', true],
  ['unreadable hash', true],
  ['missing hash', true],
  ['unreadable inspect', true],
  ['missing health status', true],
  ['image inspect failure', true],
  ['missing image', true],
  ['list failure', true],
  ['second prerequisite missing', true],
  ['second container unhealthy', true],
] as const;

for (const [scenario, starts] of cases) {
  Deno.test(`warm prerequisites: ${scenario}`, async () => {
    const { project } = await createProject('warm-prerequisites', [
      'tasks: { hello: { service: web, requires: [store, web], argv: [hello] } }',
    ]);

    const stack = fakeStack();
    let composeProject = '';
    let hashRead = false;
    const requests: string[][] = [];

    const runner = {
      async run(request: Parameters<typeof stack.runner.run>[0]) {
        const { argv } = request;
        requests.push(argv);

        if (argv[0] === 'compose') {
          composeProject = composeProjectOf(argv);

          if (composeTail(argv).slice(0, 2).join(' ') === 'config --hash') {
            hashRead = true;

            if (scenario === 'throwing hash') {
              throw new Error('hash probe unreadable');
            }

            assertEquals(composeTail(argv), ['config', '--hash', 'store,web']);

            return succeed(
              outcome({
                exitCode: scenario === 'hash command failure' ? 1 : 0,
                truncated: scenario === 'truncated hash',
                stdout:
                  (
                    {
                      'unreadable hash': '{}',
                      'duplicate hash': 'store hash-store\nstore hash-store\nweb hash-web\n',
                      'missing hash': 'store hash-store\n',
                    } as Record<string, string>
                  )[scenario] ?? 'store hash-store\nweb hash-web\n',
              }),
            );
          }
        }

        if (
          hashRead &&
          argv[0] === 'ps' &&
          argv.includes(`label=com.docker.compose.project=${composeProject}`)
        ) {
          return succeed(
            outcome({
              exitCode: scenario === 'list failure' ? 1 : 0,
              stdout:
                (
                  {
                    'missing container': '',
                    'second prerequisite missing': 'store-id\n',
                  } as Record<string, string>
                )[scenario] ?? 'store-id\nweb-id\n',
            }),
          );
        }

        if (argv[0] === 'container' && argv[1] === 'inspect' && argv[3].includes('"image"')) {
          if (scenario === 'throwing inspect') {
            throw new Error('probe unreadable');
          }

          let health: string | null = 'healthy';

          if (['unhealthy', 'starting'].includes(scenario)) {
            health = scenario;
          }

          if (
            ['no healthcheck', 'disabled healthcheck', 'missing health status'].includes(scenario)
          ) {
            health = null;
          }

          const containers = ['store', 'web'].map((service) => ({
            image: scenario === 'image mismatch' ? 'old-image' : 'current-image',
            labels: {
              'com.docker.compose.project':
                scenario === 'wrong project' ? 'another-project' : composeProject,
              'com.docker.compose.service': service,
              'com.docker.compose.oneoff': scenario === 'oneoff container' ? 'True' : 'False',
              'com.docker.compose.config-hash':
                scenario === 'hash mismatch' ? 'old-hash' : `hash-${service}`,
            },
            status: scenario === 'stopped' ? 'exited' : 'running',
            health,
            healthcheck:
              scenario === 'no healthcheck'
                ? null
                : { Test: scenario === 'disabled healthcheck' ? ['NONE'] : ['CMD', 'true'] },
          }));

          if (scenario === 'second prerequisite missing') {
            containers.pop();
          }

          if (scenario === 'second container unhealthy') {
            containers[1].health = 'unhealthy';
          }

          return succeed(
            outcome({
              exitCode: scenario === 'inspect failure' ? 1 : 0,
              stdout:
                scenario === 'unreadable inspect'
                  ? '{}'
                  : containers.map((container) => JSON.stringify(container)).join('\n'),
            }),
          );
        }

        if (argv[0] === 'image' && argv[1] === 'inspect' && argv[3] === '{{json .Id}}') {
          if (scenario === 'throwing image inspect') {
            throw new Error('image probe unreadable');
          }

          return succeed(
            outcome({
              exitCode: scenario === 'image inspect failure' ? 1 : 0,
              stdout:
                ({ 'missing image': '', 'unreadable image': '{}' } as Record<string, string>)[
                  scenario
                ] ?? '"current-image"\n',
            }),
          );
        }

        return stack.runner.run(request);
      },
    };

    const result = await runAce({ args: ['run', 'hello'], cwd: project, runner });
    assertEquals(result.code, 0);
    assertEquals(hashRead, true);
    assertEquals(
      requests
        .filter((argv) => argv[0] === 'compose' && composeTail(argv)[0] === 'up')
        .map(composeTail),
      starts ? [['up', '-d', '--wait', 'store', 'web']] : [],
    );
  });
}

Deno.test('warm prerequisite probes start before the hash command finishes', async () => {
  const { project } = await createProject('warm-probe-overlap', [
    'tasks: { hello: { service: web, requires: [store], argv: [hello] } }',
  ]);

  const stack = fakeStack();
  let hashStarted = false;
  let listed = false;
  let images = false;
  let release!: () => void;

  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });

  let overlapped = false;

  const runner = {
    async run(request: Parameters<typeof stack.runner.run>[0]) {
      const { argv } = request;

      if (argv[0] === 'compose' && composeTail(argv)[1] === '--hash') {
        hashStarted = true;
        const timer = setTimeout(release, 100);

        try {
          await ready;
          overlapped = listed && images;
        } finally {
          clearTimeout(timer);
        }

        return succeed(outcome({ stdout: 'store hash-store\n' }));
      }

      if (
        hashStarted &&
        argv[0] === 'ps' &&
        argv.includes('label=com.docker.compose.oneoff=False')
      ) {
        listed = true;

        if (images) {
          release();
        }
      }

      if (hashStarted && argv[0] === 'image' && argv[1] === 'inspect') {
        images = true;

        if (listed) {
          release();
        }
      }

      return stack.runner.run(request);
    },
  };

  const ran = await runAce({ args: ['run', 'hello', '--json'], cwd: project, runner });

  assertEquals(ran.code, 0);
  assertEquals(overlapped, true);
});
