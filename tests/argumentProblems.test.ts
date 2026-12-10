import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { envelope, runAce, testRoot } from './helpers/derivedProject.ts';

type Refusal = {
  errors: { id: string; [parameter: string]: unknown }[];
  problem?: string;
  usage?: string | null;
};

async function refusal(args: string[]): Promise<Refusal> {
  const cwd = join(testRoot, 'argument-problems');

  await Deno.mkdir(cwd, { recursive: true });

  const { stdout } = await runAce({
    args: [...args, '--json'],
    cwd,
    runner: createProcessRunner(),
  });

  const parsed = envelope(stdout) as unknown as {
    result: { errors: { id: string; [parameter: string]: unknown }[] };
    report: { arguments?: { problem: string; usage: string | null } };
  };

  return { errors: parsed.result.errors, ...parsed.report.arguments };
}

// The identifier stays `arguments_invalid`; the report says what was wrong and how the command goes.
Deno.test('a refused command says which argument was wrong and shows its usage', async () => {
  const cases: [string[], string, string | null][] = [
    [
      ['deploy', 'homelab'],
      'The version or branch to deploy is missing.',
      'ace deploy <environment> <version|branch> [-- args...]',
    ],
    [
      ['deploy'],
      'The environment to deploy to is missing.',
      'ace deploy <environment> <version|branch> [-- args...]',
    ],
    [['deploys', 'homelab', 'main'], 'Unexpected argument main.', 'ace deploys [environment]'],
    [
      ['up', '--project', 'shop'],
      'Unknown option --project.',
      'ace up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]',
    ],
    [
      ['up', '--project=shop'],
      'Unknown option --project.',
      'ace up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]',
    ],
    [
      ['logs', '--tail', 'many'],
      '--tail needs a whole number of lines.',
      'ace logs [service] [--tail <count>] [--follow]',
    ],
    [
      ['workspace', 'create', 'red', '--branch', 'app'],
      '--branch needs repo:branch, not app.',
      'ace workspace create <name> [--branch repo:branch]',
    ],
    [
      ['stop', '--force'],
      '--force only goes with up, down, workspace remove, workspace prune and volume import.',
      'ace stop [service ...]',
    ],
    [
      ['share', '--provider', 'localtunnel'],
      '--provider needs cloudflare or ngrok.',
      'ace share [endpoint ...] [--all] [--provider cloudflare|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop]',
    ],
    [
      ['share', '--stop', '--provider', 'ngrok'],
      '--stop takes no --provider, --hostname, --auth or --rewrite-host: it stops sharing whatever the provider.',
      'ace share [endpoint ...] [--all] [--provider cloudflare|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop]',
    ],
    [
      ['share', 'web', '--all'],
      '--all shares every endpoint: drop web.',
      'ace share [endpoint ...] [--all] [--provider cloudflare|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop]',
    ],
    [['status', '--rewrite-host'], '--rewrite-host only goes with share.', 'ace status'],
    [['status', '--index', '2'], '--index only goes with debug.', 'ace status'],
    [
      ['debug', 'web', '--index', '0'],
      '--index needs the number of a container of the service, counted from 1.',
      'ace debug [service] [--index <n>]',
    ],
    [
      ['debug', 'web', 'api'],
      'debug takes one service, but got api too.',
      'ace debug [service] [--index <n>]',
    ],
    [
      ['debug', '--index', '2'],
      '--index needs the service whose container it counts.',
      'ace debug [service] [--index <n>]',
    ],
    [
      ['share', 'web', 'admin', '--hostname', 'demo.example.com'],
      '--hostname names one endpoint: share one at a time, or set ACE_SHARE_DOMAIN for a hostname each.',
      'ace share [endpoint ...] [--all] [--provider cloudflare|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop]',
    ],
    [
      ['status', '--hostname', 'demo.example.com'],
      '--hostname only goes with share.',
      'ace status',
    ],
    [
      ['open', '--provider', 'ngrok'],
      '--provider only goes with share.',
      'ace open [endpoint] [--print]',
    ],
    [
      ['down', '--all'],
      '--all only goes with workspace prune and share.',
      'ace down [--volumes] [--force] [--rmi local]',
    ],
    [
      ['down', 'web'],
      'down takes no service names, but got web.',
      'ace down [--volumes] [--force] [--rmi local]',
    ],
    [
      ['workspace', 'rename', 'red'],
      'Unknown workspace action rename: use create, list, path, remove or prune.',
      null,
    ],
    [['plan', 'task'], 'The task to plan is missing.', 'ace plan task <task>'],
    [
      ['plan', 'task', 'test', 'extra'],
      'plan task takes one task, but got test, extra.',
      'ace plan task <task>',
    ],
    [['init', 'shop'], 'Unexpected argument shop.', 'ace init [--seed all|none|<volume>,...]'],
    [
      ['init', '-w', 'feature'],
      'init takes no -w: it writes ace.yaml in the current folder, before any workspace exists.',
      'ace init [--seed all|none|<volume>,...]',
    ],
    [
      ['plan', 'init', 'shop'],
      'Unexpected argument shop.',
      'ace plan init [--seed all|none|<volume>,...]',
    ],
    [
      ['init', '--seed', ','],
      '--seed needs all, none or volume names separated by commas.',
      'ace init [--seed all|none|<volume>,...]',
    ],
    [
      ['up', '--services', ','],
      '--services needs service names separated by commas.',
      'ace up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]',
    ],
    [
      ['init', '--seed='],
      '--seed needs all, none or volume names separated by commas.',
      'ace init [--seed all|none|<volume>,...]',
    ],
    [['doctor', '--seed', 'all'], '--seed only goes with init and plan init.', 'ace doctor'],
    [['plan', 'build'], 'Unknown plan build: use up, task, deploy, ops or init.', null],
    [['frobnicate'], 'Unknown command frobnicate.', null],
    [['frobnicate', 'now'], 'Unknown command frobnicate.', null],
  ];

  for (const [args, problem, usage] of cases) {
    assertEquals(
      await refusal(args),
      { errors: [{ id: 'arguments_invalid' }], problem, usage },
      args.join(' '),
    );
  }
});

Deno.test('the readable refusal prints the problem and the usage line', async () => {
  const cwd = join(testRoot, 'argument-problems');

  await Deno.mkdir(cwd, { recursive: true });

  const { code, stdout } = await runAce({
    args: ['deploy', 'homelab'],
    cwd,
    runner: createProcessRunner(),
  });

  assertEquals(code, 2);

  assertEquals(
    stdout,
    [
      'arguments_invalid: The version or branch to deploy is missing.',
      '  Usage: ace deploy <environment> <version|branch> [-- args...]',
      '',
    ].join('\n'),
  );
});

Deno.test('--name= with nothing after it is a missing value, not an unknown option', async () => {
  const cwd = join(testRoot, 'argument-problems');

  await Deno.mkdir(cwd, { recursive: true });

  const up =
    'ace up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]';

  const cases: [string[], string, string][] = [
    [
      ['init', '--seed='],
      '--seed needs all, none or volume names separated by commas.',
      'ace init [--seed all|none|<volume>,...]',
    ],
    [
      ['logs', '--tail='],
      '--tail needs a whole number of lines.',
      'ace logs [service] [--tail <count>] [--follow]',
    ],
    [['up', '--root='], '--root needs a folder.', up],
    [['up', '--branch='], '--branch needs repo:branch.', up],
    [['up', '--project='], 'Unknown option --project.', up],
  ];

  for (const [args, problem, usage] of cases) {
    const { code, stdout } = await runAce({ args, cwd, runner: createProcessRunner() });

    assertEquals(code, 2, args.join(' '));
    assertEquals(stdout, `arguments_invalid: ${problem}\n  Usage: ${usage}\n`, args.join(' '));
  }
});

Deno.test('an option given without its value is refused with its own message', async () => {
  const cwd = join(testRoot, 'argument-problems');

  await Deno.mkdir(cwd, { recursive: true });

  const up =
    'ace up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]';

  const volumeImport =
    'ace volume import --from <project> [--map old=new] [--move] [--dry-run] [-f]';

  const share =
    'ace share [endpoint ...] [--all] [--provider cloudflare|ngrok] [--hostname <host>] [--auth] [--rewrite-host] [--yes] [--stop]';

  const workspace = '--workspace needs a name.';

  const options: [string[], string, string, string][] = [
    [['status'], '--workspace', workspace, 'ace status'],
    [['status'], '-w', workspace, 'ace status'],
    [['up'], '--root', '--root needs a folder.', up],
    [['up'], '--services', '--services needs service names separated by commas.', up],
    [['up'], '--branch', '--branch needs repo:branch.', up],
    [['up'], '--profile', '--profile needs a profile name.', up],
    [['up'], '--variant', '--variant needs a variant name from ace.yaml.', up],
    [['up'], '--set', '--set needs NAME=value with a capitalized name.', up],
    [['up'], '--seed-strategy', '--seed-strategy needs reflink, overlay or copy.', up],
    [
      ['volume', 'import'],
      '--from',
      '--from needs the Compose project name of the old stack.',
      volumeImport,
    ],
    [['volume', 'import'], '--map', '--map needs old=new volume keys.', volumeImport],
    [
      ['init'],
      '--seed',
      '--seed needs all, none or volume names separated by commas.',
      'ace init [--seed all|none|<volume>,...]',
    ],
    [
      ['logs'],
      '--tail',
      '--tail needs a whole number of lines.',
      'ace logs [service] [--tail <count>] [--follow]',
    ],
    [
      ['run', 'test'],
      '--shards',
      '--shards needs a count from 1 to 64.',
      'ace run [task] [-- args...]',
    ],
    [
      ['down'],
      '--rmi',
      '--rmi requires local (all is not supported).',
      'ace down [--volumes] [--force] [--rmi local]',
    ],
    [['share'], '--provider', '--provider needs cloudflare or ngrok.', share],
    [
      ['share'],
      '--hostname',
      '--hostname needs a hostname of your provider account, such as demo.example.com.',
      share,
    ],
    [
      ['debug', 'web'],
      '--index',
      '--index needs the number of a container of the service, counted from 1.',
      'ace debug [service] [--index <n>]',
    ],
    [['status'], '--format', '--format only takes json.', 'ace status'],
  ];

  for (const [command, option, problem, usage] of options) {
    const forms = [
      [...command, option],
      [...command, option, '--quiet'],
      [...command, `${option}=`],
      [...command, option, ''],
    ];

    for (const args of forms) {
      const { code, stdout } = await runAce({ args, cwd, runner: createProcessRunner() });
      const line = JSON.stringify(args);

      assertEquals(code, 2, line);
      assertEquals(stdout, `arguments_invalid: ${problem}\n  Usage: ${usage}\n`, line);
    }
  }
});

Deno.test('a value given elsewhere on the line does not excuse a bare option', async () => {
  const up =
    'ace up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]';

  const cases: [string[], string, string][] = [
    [['up', '--services'], '--services needs service names separated by commas.', up],
    [
      ['up', '--services', '--services', 'web'],
      '--services needs service names separated by commas.',
      up,
    ],
    [['up', '--profile', 'debug', '--profile'], '--profile needs a profile name.', up],
    [
      ['logs', '--tail', '--tail', '5'],
      '--tail needs a whole number of lines.',
      'ace logs [service] [--tail <count>] [--follow]',
    ],
    [['status', '-w', '--workspace', 'red'], '--workspace needs a name.', 'ace status'],
  ];

  for (const [args, problem, usage] of cases) {
    assertEquals(
      await refusal(args),
      { errors: [{ id: 'arguments_invalid' }], problem, usage },
      args.join(' '),
    );
  }
});
