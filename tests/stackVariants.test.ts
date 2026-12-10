import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { composeTail, type FakeContainer, fakeStack } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  fixtureProjectName,
  manifestText,
  runAce,
} from './helpers/derivedProject.ts';

const composeProject = await fixtureProjectName('variants');

async function fixture() {
  const created = await createProject('variants', [
    'variables: { SHOP_OFFLINE: "true" }',
    'variants: { online: { variables: { SHOP_OFFLINE: "false", SHOP_IMAGE: "{namespace}-on" } } }',
  ]);

  return { ...created, variantFile: join(created.project, '.ace', 'variant.json') };
}

function container(service: string): FakeContainer {
  return {
    name: `${composeProject}-${service}-1`,
    project: composeProject,
    service,
    status: 'running',
    hostPorts: service === 'web' ? { '80/tcp': '38080' } : {},
  };
}

// A stack brought up with the `online` variant: its containers, and the variant Ace saved for it.
async function runningOnline(variantFile: string) {
  await Deno.mkdir(join(variantFile, '..'), { recursive: true });

  await Deno.writeTextFile(
    variantFile,
    JSON.stringify({ stack: composeProject, variant: 'online', set: {} }),
  );

  return fakeStack({ containers: [container('web'), container('store')] });
}

function lifecycle(requests: ProcessRequest[], verb: string): ProcessRequest | undefined {
  return requests.find((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === verb);
}

function files(request: ProcessRequest): string[] {
  return request.argv.flatMap((word, index) => (request.argv[index - 1] === '-f' ? [word] : []));
}

Deno.test(
  'up --variant renders the variant and saves it without touching the services',
  async () => {
    const { project, variantFile } = await fixture();
    const stack = fakeStack();

    const { code } = await runAce({
      args: ['up', '--variant', 'online', '--set', 'SHOP_EXTRA=a:b'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);

    const up = lifecycle(stack.requests, 'up')!;

    assertEquals(up.env.SHOP_OFFLINE, 'false');
    assertEquals(up.env.SHOP_IMAGE, `${composeProject}-on`);
    assertEquals(up.env.SHOP_EXTRA, 'a:b');
    // No file of Ace's joins the stack's own: a label that changed with the variant would make
    // Compose recreate every service, even those whose configuration the variant leaves alone.
    assertEquals(files(up), [join(project, 'compose.yaml')]);

    assertEquals(JSON.parse(await Deno.readTextFile(variantFile)), {
      stack: composeProject,
      variant: 'online',
      set: { SHOP_EXTRA: 'a:b' },
    });
  },
);

Deno.test(
  'a stack without a variant keeps no variant file and gets the project values',
  async () => {
    const { project, variantFile } = await fixture();
    await Deno.mkdir(join(project, '.ace'), { recursive: true });
    // Left by a stack brought up with a variant and taken down outside Ace since.
    await Deno.writeTextFile(
      variantFile,
      JSON.stringify({ stack: composeProject, variant: 'online', set: {} }),
    );

    const stack = fakeStack();

    const { code } = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

    assertEquals(code, 0);

    const up = lifecycle(stack.requests, 'up')!;

    assertEquals(up.env.SHOP_OFFLINE, 'true');
    assertEquals('SHOP_IMAGE' in up.env, false);
    assertEquals(files(up), [join(project, 'compose.yaml')]);
    assertEquals(await Deno.stat(variantFile).catch(() => null), null);
  },
);

Deno.test('later commands use the variant the running stack was brought up with', async () => {
  const { project, variantFile } = await fixture();
  const stack = await runningOnline(variantFile);

  const { code } = await runAce({ args: ['restart', 'web'], cwd: project, runner: stack.runner });

  assertEquals(code, 0);

  const restart = lifecycle(stack.requests, 'restart')!;

  assertEquals(restart.env.SHOP_OFFLINE, 'false');
  assertEquals(files(restart), [join(project, 'compose.yaml')]);

  const status = await runAce({
    args: ['status', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const data = envelope(status.stdout).result.data as { variant: unknown };

  assertEquals(data.variant, { name: 'online', set: {} });

  const readable = await runAce({ args: ['status'], cwd: project, runner: stack.runner });

  assertEquals(readable.stdout.split('\n')[1], 'variant online');
});

Deno.test('exec with another variant than the running stack is refused', async () => {
  const { project, variantFile } = await fixture();
  const stack = await runningOnline(variantFile);

  const { code, stdout } = await runAce({
    args: ['exec', '--json', '--set', 'SHOP_OFFLINE=true', 'web', 'ls'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 3);

  assertEquals(envelope(stdout).result.errors, [
    { id: 'variant_mismatch', running: 'online', asked: 'SHOP_OFFLINE' },
  ]);

  assertEquals(lifecycle(stack.requests, 'exec'), undefined);
});

Deno.test(
  'up with another variant re-applies a running stack instead of saying it is up',
  async () => {
    const { project } = await fixture();
    const stack = fakeStack({ containers: [container('web'), container('store')] });

    const same = await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

    assertEquals(same.code, 0);
    assertEquals(
      (envelope(same.stdout).result.data as { alreadyRunning: boolean }).alreadyRunning,
      true,
    );

    assertEquals(lifecycle(stack.requests, 'up'), undefined);

    const { code } = await runAce({
      args: ['up', '--variant', 'online'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);
    assertEquals(lifecycle(stack.requests, 'up')!.env.SHOP_OFFLINE, 'false');
  },
);

Deno.test('variant arguments are checked before anything runs', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const unknown = await runAce({
    args: ['up', '--json', '--variant', 'ghost'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(unknown.code, 2);
  assertEquals(envelope(unknown.stdout).result.errors, [{ id: 'variant_unknown' }]);

  const refusals: Array<[string[], string]> = [
    [['up', '--set', 'lower=1'], '--set needs NAME=value with a capitalized name, not lower=1.'],
    [['up', '--set', 'ACE_X=1'], '--set cannot set ACE_X: ACE_* names are reserved for Ace.'],
    [['logs', '--variant', 'online'], '--variant only goes with up, run, exec or plan.'],
  ];

  for (const [args, problem] of refusals) {
    const refused = await runAce({ args: [...args, '--json'], cwd: project, runner: stack.runner });
    const report = JSON.parse(refused.stdout).report as { arguments: { problem: string } };

    assertEquals(refused.code, 2);
    assertEquals(report.arguments.problem, problem);
  }

  assertEquals(
    stack.requests.filter((r) => r.argv[0] === 'compose'),
    [],
  );
});

Deno.test('variant variables follow the project variable rules', async () => {
  const { project } = await createProject('variants-rules');

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText(['variants: { online: { variables: { ACE_OFFLINE: "false" } } }']),
  );

  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['status', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 3);
  assertEquals(envelope(stdout).result.errors, [{ id: 'variable_name_reserved' }]);
});
