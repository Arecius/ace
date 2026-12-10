import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { fail } from '@/core/operation.ts';
import { exitCode, renderEnvelope } from '@/cli/output.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import {
  proxyContainer,
  proxyDataVolume,
  proxyProject,
  proxyRouteLabel,
} from '@/stacks/lib/proxyConfig.ts';
import { stackOwner } from '@/workspaces/lib/stackOwner.ts';
import { composeProjectOf, composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import {
  createProject,
  fixtureProjectName,
  manifestText,
  runAce,
  testRoot,
} from './helpers/derivedProject.ts';
import { within } from './helpers/deadline.ts';

// Wraps fakeStack so proxy Docker calls (`ace-proxy`, its networks, `caddy validate/reload/cat`)
// behave realistically alongside normal Compose stack operations.
function proxyAwareRunner(base: ReturnType<typeof fakeStack>) {
  let proxyRunning = false;
  let caVolume = false;
  // The stack networks the proxy is connected to, besides Docker's own `bridge`.
  const connected = new Set<string>();
  const events: string[] = [];
  const control = { failValidate: false };

  const runner: ProcessRunner = {
    run: async (request: ProcessRequest) => {
      const { executable, argv } = request;

      if (executable !== 'docker') {
        return base.runner.run(request);
      }

      if (argv[0] === 'container' && argv[1] === 'inspect' && argv.at(-1) === proxyContainer) {
        return proxyRunning
          ? outcome({
              stdout: JSON.stringify([
                {
                  Id: 'proxy-cid',
                  State: { Status: 'running', ExitCode: 0 },
                  NetworkSettings: {
                    Networks: Object.fromEntries(
                      ['bridge', ...connected].map((name) => [name, {}]),
                    ),
                  },
                  Mounts: [],
                },
              ]),
            })
          : outcome({ exitCode: 1, stderr: `No such container: ${proxyContainer}` });
      }

      if (argv[0] === 'volume' && argv[1] === 'inspect' && argv.at(-1) === proxyDataVolume) {
        return caVolume
          ? outcome({ stdout: JSON.stringify([{ Name: proxyDataVolume }]) })
          : outcome({ exitCode: 1, stderr: `No such volume: ${proxyDataVolume}` });
      }

      if (argv[0] === 'volume' && argv[1] === 'rm' && argv[2] === proxyDataVolume) {
        caVolume = false;

        return outcome({ stdout: `${proxyDataVolume}\n` });
      }

      const validating =
        (argv[0] === 'run' && argv.includes('caddy') && argv.includes('validate')) ||
        (argv[0] === 'exec' && argv[1] === proxyContainer && argv.includes('validate'));

      if (validating) {
        events.push('caddy:validate');

        return control.failValidate
          ? outcome({ exitCode: 1, stderr: 'invalid configuration' })
          : outcome();
      }

      if (argv[0] === 'network' && argv[1] === 'connect' && argv.at(-1) === proxyContainer) {
        events.push(`network:connect:${argv[2]}`);
        connected.add(argv[2]);

        return outcome();
      }

      if (argv[0] === 'network' && argv[1] === 'disconnect' && argv.at(-1) === proxyContainer) {
        events.push(`network:disconnect:${argv[2]}`);
        connected.delete(argv[2]);

        return outcome();
      }

      if (argv[0] === 'exec' && argv[1] === proxyContainer && argv.includes('reload')) {
        events.push('caddy:reload');

        return outcome();
      }

      if (argv[0] === 'exec' && argv[1] === proxyContainer && argv.includes('cat')) {
        return outcome({
          stdout: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
        });
      }

      if (argv[0] === 'run' && argv.includes('--name') && argv.includes(proxyContainer)) {
        events.push('proxy:start');
        proxyRunning = true;
        caVolume = true;
        connected.clear();

        return outcome({ stdout: 'proxy-cid\n' });
      }

      if (argv[0] === 'rm' && argv.at(-1) === proxyContainer) {
        events.push('proxy:stop');
        proxyRunning = false;
        connected.clear();

        return outcome({ stdout: `${proxyContainer}\n` });
      }

      // Attach route labels written into `.ace/proxy-routes.json` onto fake containers on `up`.
      if (argv[0] === 'compose' && composeTail(argv)[0] === 'up') {
        events.push('compose:up');

        const result = await base.runner.run(request);
        const overrideIndex = argv.findIndex((arg) => arg.endsWith('proxy-routes.json'));

        if (overrideIndex !== -1) {
          const override = JSON.parse(await Deno.readTextFile(argv[overrideIndex]));

          for (const [service, config] of Object.entries(
            override.services as Record<string, { labels?: Record<string, string> }>,
          )) {
            const label = config.labels?.[proxyRouteLabel];

            if (label) {
              for (const container of base.containers.values()) {
                if (container.service === service && container.project === composeProjectOf(argv)) {
                  container.labels = { ...container.labels, [proxyRouteLabel]: label };
                }
              }
            }
          }
        }

        return result;
      }

      if (argv[0] === 'compose' && composeTail(argv)[0] === 'down') {
        const stack = composeProjectOf(argv);

        // Docker will not remove a network while the proxy is still on it.
        if ([...connected].some((network) => network.startsWith(`${stack}_`))) {
          return outcome({
            exitCode: 1,
            stderr: `Network ${stack}_default Resource is still in use: network has active endpoints`,
          });
        }

        events.push('compose:down');
      }

      if (argv[0] === 'compose' && composeTail(argv)[0] === 'stop') {
        events.push('compose:stop');

        const result = await base.runner.run(request);
        const composeProject = composeProjectOf(argv);

        for (const container of base.containers.values()) {
          if (container.project === composeProject) {
            container.status = 'exited';
          }
        }

        return result;
      }

      return base.runner.run(request);
    },
  };

  return {
    runner,
    events,
    control,
    isProxyRunning: () => proxyRunning,
    connectedNetworks: () => [...connected],
    // The proxy container goes away on its own, as when Docker or the machine restarts.
    loseProxy: () => {
      proxyRunning = false;
      connected.clear();
    },
  };
}

Deno.test(
  'domain stack up/status/plan/open/stop/down integrates proxy lifecycle and displays URLs',
  async () => {
    const proxyDir = join(testRoot, 'proxy-e2e-runtime');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    const previousProxyDir = Deno.env.get('ACE_PROXY_DIR');
    Deno.env.set('ACE_PROXY_DIR', proxyDir);

    try {
      const { project } = await createProject('proxydomain');

      await Deno.writeTextFile(
        join(project, 'ace.yaml'),
        manifestText().replace(
          'endpoints: { web: { service: web, port: web } }',
          'endpoints: { web: { service: web, port: web, domain: { wildcard: true } } }',
        ),
      );

      const stack = fakeStack();
      const fake = proxyAwareRunner(stack);
      const stackNetwork = `${await fixtureProjectName('proxydomain')}_default`;
      const routesFile = join(project, '.ace', 'proxy-routes.json');

      const planned = await runAce({ args: ['plan', 'up'], cwd: project, runner: fake.runner });
      assertEquals(planned.code, 0, planned.stdout);
      assertStringIncludes(planned.stdout, 'https://shop.localhost/');
      assertStringIncludes(planned.stdout, '*.shop.localhost');

      // A look at the plan writes nothing into the workspace.
      assertEquals(await Deno.stat(routesFile).catch(() => null), null);

      const opened = await runAce({
        args: ['open', '--print'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(opened.code, 0, opened.stdout);
      assertEquals(opened.stdout, 'https://shop.localhost/\n');

      const up = await runAce({ args: ['up'], cwd: project, runner: fake.runner });
      assertEquals(up.code, 0, up.stdout);
      assertStringIncludes(up.stdout, 'Endpoints');
      assertStringIncludes(up.stdout, 'https://shop.localhost/');
      assertEquals(fake.isProxyRunning(), true);
      assertEquals(fake.events, [
        'compose:up',
        'caddy:validate',
        'proxy:start',
        `network:connect:${stackNetwork}`,
      ]);

      // The alias is on the service's own network; no network is shared between stacks.
      const written = JSON.parse(await Deno.readTextFile(routesFile));

      assertEquals(Object.keys(written), ['services']);
      assertEquals(Object.keys(written.services.web.networks), ['default']);
      assertEquals(written.services.web.networks.default.aliases.length, 1);
      assertEquals(fake.connectedNetworks(), [stackNetwork]);

      const status = await runAce({ args: ['status'], cwd: project, runner: fake.runner });
      assertEquals(status.code, 0, status.stdout);
      assertStringIncludes(status.stdout, 'https://shop.localhost/');

      const proxyStatus = await runAce({
        args: ['proxy', 'status'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(proxyStatus.code, 0, proxyStatus.stdout);
      assertStringIncludes(proxyStatus.stdout, 'Proxy running');
      assertStringIncludes(proxyStatus.stdout, 'https://shop.localhost/');

      const trustPrint = await runAce({
        args: ['proxy', 'trust', '--print'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(trustPrint.code, 0, trustPrint.stdout);
      assertStringIncludes(trustPrint.stdout, 'caddy-root-ca.crt');

      const stopped = await runAce({ args: ['stop'], cwd: project, runner: fake.runner });
      assertEquals(stopped.code, 0, stopped.stdout);
      assertEquals(fake.isProxyRunning(), false);

      // Starting a named workspace starts proxy again, and workspace remove stops it when idle.
      const featureUp = await runAce({
        args: ['up', '-w', 'feature'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(featureUp.code, 0, featureUp.stdout);
      assertStringIncludes(featureUp.stdout, 'https://shop-feature.localhost/');
      assertEquals(fake.isProxyRunning(), true);

      const removed = await runAce({
        args: ['workspace', 'remove', 'feature', '--yes', '--delete-data'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(removed.code, 0, removed.stdout);
      assertEquals(fake.isProxyRunning(), false);

      const proxyUp = await runAce({ args: ['proxy', 'up'], cwd: project, runner: fake.runner });
      assertEquals(proxyUp.code, 0, proxyUp.stdout);
      assertStringIncludes(proxyUp.stdout, 'Proxy is stopped');

      const down = await runAce({ args: ['down'], cwd: project, runner: fake.runner });
      assertEquals(down.code, 0, down.stdout);
      assertEquals(fake.isProxyRunning(), false);

      const proxyDown = await runAce({
        args: ['proxy', 'down', '--volumes'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(proxyDown.code, 0, proxyDown.stdout);
      assertEquals(fake.connectedNetworks(), []);
    } finally {
      if (previousProxyDir === undefined) {
        Deno.env.delete('ACE_PROXY_DIR');
      } else {
        Deno.env.set('ACE_PROXY_DIR', previousProxyDir);
      }
    }
  },
);

async function routedProject(name: string) {
  const { base, project } = await createProject(name);

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText().replace(
      'endpoints: { web: { service: web, port: web } }',
      'endpoints: { web: { service: web, port: web, domain: true } }',
    ),
  );

  return { base, project };
}

async function withProxyDir<T>(name: string, run: () => Promise<T>): Promise<T> {
  const proxyDir = join(testRoot, name);
  await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

  const previous = Deno.env.get('ACE_PROXY_DIR');
  Deno.env.set('ACE_PROXY_DIR', proxyDir);

  try {
    return await run();
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_PROXY_DIR');
    } else {
      Deno.env.set('ACE_PROXY_DIR', previous);
    }
  }
}

Deno.test('ace up on a stack that is already up brings a lost proxy back', async () => {
  await withProxyDir('proxy-heal-runtime', async () => {
    const { project } = await routedProject('proxyheal');
    const fake = proxyAwareRunner(fakeStack());

    const first = await runAce({ args: ['up'], cwd: project, runner: fake.runner });
    assertEquals(first.code, 0, first.stdout);
    assertEquals(fake.isProxyRunning(), true);

    fake.loseProxy();
    assertEquals(fake.isProxyRunning(), false);

    const again = await runAce({ args: ['up'], cwd: project, runner: fake.runner });

    assertEquals(again.code, 0, again.stdout);
    assertStringIncludes(again.stdout, 'is already up');
    assertEquals(fake.isProxyRunning(), true);
    assertEquals(fake.events.filter((event) => event === 'proxy:start').length, 2);
    assertEquals(fake.events.filter((event) => event === 'compose:up').length, 1);
  });
});

Deno.test(
  'ace down takes the proxy off the stack networks first and finishes when the proxy cannot sync',
  async () => {
    await withProxyDir('proxy-teardown-runtime', async () => {
      const { base, project } = await routedProject('proxyteardown');
      const fake = proxyAwareRunner(fakeStack());
      const stackNetwork = `${await fixtureProjectName('proxyteardown')}_default`;
      const featureNetwork = `${await fixtureProjectName('proxyteardown', 'feature')}_default`;

      for (const args of [['up'], ['up', '-w', 'feature']]) {
        const up = await runAce({ args, cwd: project, runner: fake.runner });
        assertEquals(up.code, 0, up.stdout);
      }

      assertEquals(fake.connectedNetworks().sort(), [featureNetwork, stackNetwork].sort());

      // Caddy refuses what the sync that ends the teardown would load.
      fake.control.failValidate = true;
      fake.events.length = 0;

      const down = await runAce({ args: ['down'], cwd: project, runner: fake.runner });

      assertEquals(down.code, 0, down.stdout);
      assertEquals(fake.events.slice(0, 2), [`network:disconnect:${stackNetwork}`, 'compose:down']);
      assertEquals(fake.connectedNetworks(), [featureNetwork]);

      // The same for removing a workspace: the removal is done though the proxy cannot sync.
      const removed = await runAce({
        args: ['workspace', 'remove', 'feature', '--yes', '--delete-data'],
        cwd: project,
        runner: fake.runner,
      });

      assertEquals(removed.code, 0, removed.stdout);
      assertEquals(fake.events.includes(`network:disconnect:${featureNetwork}`), true);
      assertEquals(
        await Deno.stat(join(base, 'shop-workspaces', 'feature')).catch(() => null),
        null,
      );
    });
  },
);

// Lets the attached `compose up` of `ace start` hang until `release` is called, once the runner
// it wraps has done its part, as the real one does while the stack runs.
function attachedStart(fake: ReturnType<typeof proxyAwareRunner>) {
  let release: () => void = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const runner: ProcessRunner = {
    run: async (request: ProcessRequest) => {
      const result = await fake.runner.run(request);

      if (request.argv[0] === 'ps' && request.argv.some((arg) => arg.includes(proxyRouteLabel))) {
        fake.events.push('proxy:list');
      }

      if (request.output === 'stream' && composeTail(request.argv)[0] === 'up') {
        await within('the test to free the proxy lock', held);
        fake.events.push('compose:exited');
      }

      return result;
    },
  };

  return { runner, release };
}

async function untilEvent(fake: ReturnType<typeof proxyAwareRunner>, event: string) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (fake.events.includes(event)) {
      return;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }

  throw new Error(`${event} never happened: ${fake.events.join(', ')}`);
}

Deno.test(
  'ace start syncs the proxy while compose is attached and again when it ends',
  async () => {
    await withProxyDir('proxy-start-runtime', async () => {
      const { project } = await routedProject('proxystart');
      const fake = proxyAwareRunner(fakeStack());
      const attached = attachedStart(fake);
      const stackNetwork = `${await fixtureProjectName('proxystart')}_default`;

      const started = runAce({ args: ['start', 'web'], cwd: project, runner: attached.runner });

      // The proxy serves the stack before the attached compose process has exited.
      await untilEvent(fake, `network:connect:${stackNetwork}`);

      assertEquals(fake.isProxyRunning(), true);
      assertEquals(fake.events.includes('compose:exited'), false);

      attached.release();

      const result = await within('the proxy command to end', started);

      assertEquals(result.code, 0, result.stdout);

      const exited = fake.events.indexOf('compose:exited');

      assertEquals(fake.events.slice(0, exited).includes('proxy:start'), true);
      assertEquals(fake.events.slice(exited), ['compose:exited', 'proxy:list']);
      assertEquals(fake.connectedNetworks(), [stackNetwork]);
    });
  },
);

Deno.test('ace down on a stack without domain endpoints never touches the proxy', async () => {
  await withProxyDir('proxy-plain-down-runtime', async () => {
    const { project } = await createProject('proxyplain');
    const stack = fakeStack();
    const fake = proxyAwareRunner(stack);

    assertEquals((await runAce({ args: ['up'], cwd: project, runner: fake.runner })).code, 0);

    const before = stack.requests.length;
    const down = await runAce({ args: ['down'], cwd: project, runner: fake.runner });

    assertEquals(down.code, 0, down.stdout);

    const proxyCalls = stack.requests
      .slice(before)
      .filter(({ argv }) => argv.includes(proxyContainer) || argv.includes(proxyRouteLabel));

    assertEquals(proxyCalls, []);
    assertEquals(fake.events, ['compose:up', 'compose:down']);
    assertEquals(
      await Deno.stat(join(testRoot, 'proxy-plain-down-runtime')).catch(() => null),
      null,
    );
  });
});

Deno.test('ace proxy CLI validates actions, flags, extra operands and rejects -w', async () => {
  const cwd = join(testRoot, 'proxy-args');
  await Deno.mkdir(cwd, { recursive: true });

  const cases: [string[], string][] = [
    [['proxy'], 'The proxy action is missing: use status, up, down or trust.'],
    [['proxy', 'bogus'], 'Unknown proxy action bogus: use status, up, down or trust.'],
    [['proxy', 'status', 'extra'], 'Unexpected argument extra.'],
    [
      ['proxy', 'status', '-w', 'feat'],
      'proxy takes no -w: the proxy is shared across all projects and workspaces.',
    ],
    [
      ['proxy', 'status', '--volumes'],
      '--volumes only goes with down, workspace remove, workspace prune and proxy down.',
    ],
    [['proxy', 'status', '--print'], '--print only goes with open and proxy trust.'],
  ];

  for (const [args, problem] of cases) {
    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd,
      runner: fakeStack().runner,
    });

    assertEquals(code, 2, args.join(' '));

    const parsed = JSON.parse(stdout) as {
      result: { errors: { id: string }[] };
      report: { arguments?: { problem: string } };
    };

    assertEquals(parsed.result.errors, [{ id: 'arguments_invalid' }]);
    assertEquals(parsed.report.arguments?.problem, problem);
  }
});

Deno.test(
  'stackOwner never treats ace-proxy as leftover or unknown, even for project proxy',
  async () => {
    for (const project of ['shop', 'proxy', 'ace']) {
      assertEquals(
        await stackOwner({
          project,
          stack: proxyProject,
          workingDirectories: [],
          workspacesRoot: '/tmp/workspaces',
          heldFolders: new Set(),
        }),
        'foreign',
      );
    }
  },
);

Deno.test('every proxy error identifier has a dedicated message and expected exit code', () => {
  const expected: Record<string, number> = {
    proxy_host_conflict: 3,
    proxy_network_failed: 4,
    proxy_dir_untrusted: 3,
    proxy_config_invalid: 4,
    proxy_port_conflict: 3,
    proxy_start_failed: 4,
    proxy_reload_failed: 4,
    proxy_stop_failed: 4,
    proxy_ca_missing: 3,
    proxy_ca_invalid: 4,
    proxy_trust_failed: 3,
  };

  for (const [id, code] of Object.entries(expected)) {
    const result =
      id === 'proxy_host_conflict'
        ? fail({
            id,
            host: 'shop.localhost',
            stacks: 'ace-a-default-11111111,ace-b-default-22222222',
          })
        : fail(id);

    assertEquals(exitCode(result), code, id);

    const rendered = renderEnvelope(
      {
        schemaVersion: 2,
        invocationId: 'inv',
        projectId: null,
        workspace: null,
        operation: 'Proxy.Sync',
        result,
        report: {},
      },
      false,
    );

    assert(!rendered.includes('Check the project definition and selected operation.'), id);

    if (id === 'proxy_host_conflict') {
      assertStringIncludes(
        rendered,
        'Hostname shop.localhost is claimed by multiple running stacks (ace-a-default-11111111, ace-b-default-22222222).',
      );
    }
  }
});
