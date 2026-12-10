import { assertEquals } from '@std/assert';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { createProject, envelope, fixtureProjectName, runAce } from './helpers/derivedProject.ts';

const project = await fixtureProjectName('share');
const banner = 'INF |  https://calm-river-demo.trycloudflare.com  |';

const isClientRun = ({ executable, argv }: ProcessRequest) =>
  executable === 'docker' && argv[0] === 'run' && argv.includes('--name');

// The stack's Docker with a tunnel client that comes up, and a terminal that types the answer.
function sharing(answer: string | null) {
  const stack = fakeStack({
    containers: [
      { name: `${project}-web-1`, project, service: 'web', status: 'running', hostPorts: {} },
    ],
  });

  const runner: ProcessRunner = {
    run(request) {
      const { executable, argv } = request;

      if (executable === '/bin/sh' && argv.at(-1)?.includes('read -r answer')) {
        return Promise.resolve(outcome({ stdout: answer ?? '' }));
      }

      if (executable === 'docker' && (argv[0] === 'run' || argv[0] === 'logs')) {
        stack.requests.push(request);

        return Promise.resolve(outcome({ stdout: argv[0] === 'logs' ? banner : '' }));
      }

      return stack.runner.run(request);
    },
  };

  return { runner, started: () => stack.requests.filter(isClientRun).length };
}

Deno.test('ace share asks before it publishes, and --yes answers for a script', async () => {
  const { project: cwd } = await createProject('share');

  // Nobody to ask: the refusal says how to confirm, and nothing is published.
  const script = sharing(null);
  const unasked = await runAce({ args: ['share'], cwd, runner: script.runner });

  assertEquals(unasked.code, 2, unasked.stdout);
  assertEquals(unasked.stdout.includes('share_confirmation_required: '), true, unasked.stdout);
  assertEquals(unasked.stdout.includes('Pass --yes to confirm it.'), true, unasked.stdout);
  assertEquals(script.started(), 0);

  const no = sharing('n');
  const declined = await runAce({ args: ['share'], cwd, runner: no.runner, inputIsTerminal: true });

  assertEquals(declined.code, 3, declined.stdout);

  assertEquals(
    declined.stderr.includes('Publish web on the internet? Anyone with the URL reaches it. [y/N] '),
    true,
    declined.stderr,
  );

  assertEquals(declined.stdout, 'share_declined: You answered no, so nothing was shared.\n');
  assertEquals(no.started(), 0);

  const yes = sharing('y');

  const answered = await runAce({
    args: ['share'],
    cwd,
    runner: yes.runner,
    inputIsTerminal: true,
  });

  assertEquals(answered.code, 0, answered.stdout);
  assertEquals(answered.stdout.includes('https://calm-river-demo.trycloudflare.com/'), true);
  assertEquals(yes.started(), 1);

  const flagged = sharing(null);

  const confirmed = await runAce({
    args: ['share', '--yes', '--json'],
    cwd,
    runner: flagged.runner,
  });

  assertEquals(confirmed.code, 0, confirmed.stdout);

  const { shares } = envelope(confirmed.stdout).result.data as { shares: { url: string }[] };

  assertEquals(
    shares.map(({ url }) => url),
    ['https://calm-river-demo.trycloudflare.com/'],
  );

  assertEquals(flagged.started(), 1);
});
