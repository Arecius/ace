import { RemoveComposeProject } from '@/docker/operations/removeComposeProject.ts';
import { ExecComposeService } from '@/docker/operations/execComposeService.ts';
import { FetchComposeLogs } from '@/docker/operations/fetchComposeLogs.ts';
import { RunComposeService } from '@/docker/operations/runComposeService.ts';
import { StartComposeServices } from '@/docker/operations/startComposeServices.ts';
import { FetchComposeModel } from '@/docker/operations/fetchComposeModel.ts';
import { assert, assertEquals, assertThrows } from '@std/assert';
import { join } from '@std/path';
import { createCompose, createDocker } from '@/docker/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import { createProject, runAce } from './helpers/derivedProject.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';
import { resultOf } from './helpers/result.ts';

// Match the existing terminal tests: util-linux script provides the controlling terminal.
const pty =
  Deno.build.os === 'linux' &&
  new Deno.Command('/bin/sh', {
    args: ['-c', 'script --version | grep -q util-linux'],
    stdout: 'null',
    stderr: 'null',
  }).outputSync().success;

// Reject every new process construction except the explicit, reviewed host commands below.
function bypassesSupervision(source: string): boolean {
  const executables = [...source.matchAll(/\bexecutable\s*:\s*([^,;\n}]+)/g)];

  return (
    executables.some(
      ([, value]) =>
        // cloudflared is the user's own tool, asked for the tunnels of the account as git is asked
        // for a repository: short calls that start no container.
        !['string', "'git'", "'cloudflared'", "'/usr/bin/open'", "'/usr/bin/xdg-open'"].includes(
          value.trim(),
        ),
    ) ||
    /(?:[{,]\s*)executable\s*(?=[,}])/.test(source) ||
    /\[\s*(['"`])executable\1\s*\]\s*:/.test(source) ||
    /\[[^\]\n]+\]\s*:\s*executable\b/.test(source) ||
    /\.spawn\s*\(/.test(source) ||
    /new\s+Deno\s*\.\s*Command\s*\(/.test(source)
  );
}

// The tests kept beside the code build fake requests and may name any property; only the product
// sources construct processes.
function isGuardedSource(path: string): boolean {
  return !path.split('/').includes('tests');
}

// These are the only dynamic host-script exceptions, scoped to functions rather than files.
const hostScripts = [
  // checkoutRun runs a user-provided host script for ops/status. Supervising it would require
  // parent-death handling for arbitrary scripts and their terminal process groups.
  { path: 'deploys/lib/checks.ts', pattern: /export function checkoutRun\([\s\S]*?\n}\n/ },
  // runScript runs a user-provided host deploy script. Supervising it would require parent-death
  // handling coordinated with deploy worktree cleanup and tag publication.
  { path: 'deploys/operations/runScript.ts', pattern: /\nfunction runScript\([\s\S]*?\n}\n/ },
];

function checkedSource(source: string, path: string): string {
  let checked = source;

  for (const script of hostScripts) {
    if (path === script.path) {
      checked = checked.replace(script.pattern, '');
    }
  }

  // Static host commands have fixed arguments; accept their exact construction, never a whole
  // file or a shell executable alone. Changes to those commands need another guard review.
  const staticCommands: Record<string, string[]> = {
    'stacks/operations/openBrowser.ts': ['executable: opener.executable,'],
    'deploys/operations/ops/inspect.ts': [
      `new Deno.Command('/bin/sh', {\n    args: ['-c', 'test -r "$0" && test -x "$0"', path],`,
    ],
    'cli/question.ts': [`executable: '/bin/sh',\n        argv: ['-c', readLine],`],
    'deploys/operations/deploy.ts': [
      `executable: '/bin/sh',\n        argv: ['-c', 'chmod -R u+rwx "$0"', folder],`,
    ],
    'deploys/operations/removeFolder.ts': [
      `executable: '/bin/sh',\n    argv: ['-c', 'chmod -R u+rwx "$0"', folder],`,
    ],
    'infrastructure/rootCleanup.ts': [
      `new Deno.Command('/bin/sh', {\n    args: ['-c', linux ? 'exec cat /proc/self/mountinfo' : 'exec /sbin/mount'],`,
    ],
    'deploys/operations/prepareWorktree.ts': [
      `executable: '/bin/sh',\n    argv: shellStart([probe]),`,
    ],
    'stacks/operations/proxy/trust.ts': [
      `executable: '/bin/sh',\n    argv: ['-c', plan.script, '--', certPath],`,
    ],
  };

  if (path === 'cli/question.ts') {
    assert(source.includes(`const readLine = 'IFS= read -r answer && printf %s "$answer"';`));
  }

  if (path === 'deploys/operations/prepareWorktree.ts') {
    // The allowed shell runs this generated file. Pin its contents as well as its argv.
    assertEquals(
      source.match(/await Deno\.writeTextFile\(probe,[\s\S]*?\);/g),
      [String.raw`await Deno.writeTextFile(probe, '#!/bin/sh\n', { mode: 0o700 });`],
      'the fixed host probe script needs guard review',
    );
  }

  if (path === 'stacks/operations/proxy/trust.ts') {
    // Pin the fixed macOS/Linux trust-store install commands executed by `/bin/sh`.
    assert(
      source.includes(
        `'sudo /usr/bin/security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$1"'`,
      ) &&
        source.includes(
          `'sudo cp "$1" /usr/local/share/ca-certificates/ace-proxy-ca.crt && sudo update-ca-certificates; '`,
        ) &&
        source.includes(
          `'sudo cp "$1" /etc/pki/ca-trust/source/anchors/ace-proxy-ca.crt && sudo update-ca-trust extract; '`,
        ),
      'the fixed proxy trust commands need guard review',
    );
  }

  for (const command of staticCommands[path] ?? []) {
    checked = checked.replace(command, '');
  }

  return checked;
}

Deno.test('the supervision guard rejects shorthand and computed executable properties', () => {
  for (const properties of [
    'executable',
    "executable, argv: ['-c', 'docker version']",
    'executable, argv',
    "['executable']: executable, argv",
    '[key]: executable, argv',
  ]) {
    const source = `const executable = 'sh'; runner.run({ ${properties} });`;
    assert(bypassesSupervision(source), source);
  }
});

Deno.test('the supervision guard checks the generated host probe script', async () => {
  const path = 'deploys/operations/prepareWorktree.ts';
  const source = await Deno.readTextFile(new URL(`../src/${path}`, import.meta.url));
  assert(!bypassesSupervision(checkedSource(source, path)));
  const changed = source.replace("'#!/bin/sh\\n'", "'#!/bin/sh\\ndocker version\\n'");
  assert(changed !== source);
  assertThrows(() => checkedSource(changed, path));
});

for (const failedPull of [true, false]) {
  cleanTest(`only a reported pull failure skips the name hold: ${failedPull}`, async () => {
    const stderr = failedPull
      ? ' Image app:missing Pulling \n Image app:missing Error manifest not found\n'
      : ' Image app:missing Pulling \n Image app:missing Pulled \nweb Error create response lost\nError response from daemon: create response lost\n';

    const stack = fakeStack({
      failCompose: { verb: 'run', exitCode: 1, stderr },
      images: [],
    });

    const { project } = await createProject(`pull-${failedPull}`, [
      'tasks: { test: { service: web, argv: [test] } }',
    ]);

    const started = Date.now();

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: project,
      runner: stack.runner,
      cleanupTimeoutMs: 1200,
    });

    assertEquals(JSON.parse(result.stdout).report.cleanupComplete, failedPull, result.stdout);
    assertEquals(result.code, failedPull ? 5 : 6, result.stdout);
    assertEquals(
      stack.requests.some(({ argv }) => argv[0] === 'create'),
      !failedPull,
    );

    if (failedPull) {
      assert(Date.now() - started < 1000, 'pull failure waited for the name hold');
    }
  });
}

for (const available of [true, false]) {
  cleanTest(`natural exit retains cleanup proof with image available: ${available}`, async () => {
    const stack = fakeStack({
      runOutcome: { exitCode: 1 },
      runLeavesNothing: true,
      ...(available ? {} : { images: [] }),
    });

    let pending: Promise<void> | undefined;

    const runner: ProcessRunner = {
      async run(request) {
        const result = await stack.runner.run(request);

        if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'run') {
          const { argv } = request;

          pending = new Promise<void>((done) => {
            setTimeout(() => {
              const name = argv[argv.indexOf('--name') + 1];
              stack.containers.set(name, {
                name,
                project: argv[argv.indexOf('--project-name') + 1],
                service: 'web',
                status: 'created',
                hostPorts: {},
                labels: {
                  'dev.ace.operation': argv
                    .find((value) => value.startsWith('dev.ace.operation='))!
                    .split('=')[1],
                },
              });

              done();
            }, 100);
          });
        }

        return result;
      },
    };

    const { project } = await createProject(`natural-${available}`, [
      'tasks: { test: { service: web, argv: [test] } }',
    ]);

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: project,
      runner,
      cleanupTimeoutMs: 1200,
    });

    await pending;
    const data = JSON.parse(result.stdout);
    assert(stack.requests.some(({ argv }) => argv[0] === 'create'));

    if (available) {
      assertEquals(stack.containers.size, 0, result.stdout);
      assertEquals(data.report.cleanupComplete, true);
    } else {
      // Without an image the name hold cannot succeed; report the pending cleanup honestly.
      assertEquals(stack.containers.size, 1);
      assertEquals(data.report.cleanupPending.length, 1);
      assertEquals(result.code, 6, result.stdout);
      assertEquals(data.report.cleanupComplete, false);
      assert(data.result.errors.some(({ id }: { id: string }) => id === 'cleanup_incomplete'));
    }
  });
}

Deno.test('the supervision guard rejects shell and environment wrappers', () => {
  assert(bypassesSupervision(`runner.run({ executable: shell, argv: ['-c', 'docker version'] });`));

  for (const executable of [
    '/bin/sh',
    '/bin/bash',
    '/bin/zsh',
    '/usr/bin/env',
    '/bin/fish',
    'sh',
    'bash',
    'env',
  ]) {
    for (const command of ['docker version', 'docker compose version', 'compose version']) {
      const source = `runner.run({ executable: '${executable}', argv: ['-c', '${command}'] });`;
      assert(bypassesSupervision(source), source);
      assert(
        bypassesSupervision(`new Deno.Command('${executable}', { args: ['-c', '${command}'] })`),
      );
    }
  }
});

Deno.test('the supervision guard reads the product sources, not the tests kept beside them', () => {
  assertEquals(
    [
      'docker/lib/compose.ts',
      'stacks/tests/up.test.ts',
      'stacks/tests/fakes.ts',
      'deploys/lib/checks.ts',
      'cli/tests-helper.ts',
    ].map(isGuardedSource),
    [true, false, false, true, true],
  );
});

Deno.test('Docker spawns and requests have one supervised construction boundary', async () => {
  const root = new URL('../src/', import.meta.url).pathname;
  const violations: string[] = [];

  const processBoundary = new Set([
    join(root, 'infrastructure/process/groups.ts'),
    join(root, 'infrastructure/process/runner.ts'),
    join(root, 'infrastructure/process/supervisor.ts'),
    join(root, 'infrastructure/process/terminal.ts'),
  ]);

  async function scan(folder: string): Promise<void> {
    for await (const entry of Deno.readDir(folder)) {
      const path = join(folder, entry.name);

      if (entry.isDirectory) {
        await scan(path);
      } else if (
        entry.name.endsWith('.ts') &&
        !processBoundary.has(path) &&
        isGuardedSource(path.slice(root.length))
      ) {
        const source = await Deno.readTextFile(path);
        const checked = checkedSource(source, path.slice(root.length));

        if (bypassesSupervision(checked)) {
          violations.push(path.slice(root.length));
        }
      }
    }
  }

  await scan(root);

  for (const script of hostScripts) {
    const source = await Deno.readTextFile(join(root, script.path));
    assert(script.pattern.test(source), `missing named exception: ${script.path}`);
    assert(bypassesSupervision(source), `exception no longer needed: ${script.path}`);
    assert(
      bypassesSupervision(
        checkedSource(
          `${source}\nrunner.run({ executable: '/bin/sh', argv: ['-c', 'docker version'] });`,
          script.path,
        ),
      ),
      `new shell request escaped in ${script.path}`,
    );
  }

  assertEquals(violations, [], 'Docker must go through the supervised process boundary');
});

Deno.test(
  'Docker and every Compose verb submit supervised requests to injected runners',
  async () => {
    const stack = fakeStack();
    const { signal } = new AbortController();
    const docker = createDocker({ runner: stack.runner, signal });

    const compose = createCompose({
      runner: stack.runner,
      signal,
    });

    await resultOf(() => docker.command(['info']));
    await resultOf(() => docker.command(['rm', '--force', 'app']));

    const invocation = { environment: {}, directory: Deno.cwd() };
    const input = { compose, invocation };
    const step = { ...input, service: 'web', command: ['true'], environment: {}, timeoutMs: 1000 };

    await resultOf(() => FetchComposeModel.execute(input));
    await resultOf(() => StartComposeServices.execute({ ...input, services: [], detached: true }));
    await resultOf(() => RemoveComposeProject.execute(input));
    await resultOf(() => RunComposeService.execute({ ...step, labels: {}, container: 'step' }));
    await resultOf(() => ExecComposeService.execute(step));
    await resultOf(() =>
      FetchComposeLogs.execute({ ...input, follow: false, tail: 12, timeoutMs: 1000 }),
    );

    assert(stack.requests.length >= 8);

    for (const request of stack.requests) {
      assertEquals(request.parentBound, true, request.argv.join(' '));
      assertEquals(request.group, true, request.argv.join(' '));
    }
  },
);

for (const delayed of [false, true]) {
  Deno.test(
    `supervised Docker keeps terminal input and output in the foreground${delayed ? ' after a delayed handoff' : ''}`,
    async () => {
      if (!pty) {
        return;
      }

      const { testRoot } = await import('./helpers/testRoot.ts');
      const { shellQuote } = await import('@/infrastructure/process/request.ts');
      const root = await Deno.makeTempDir({ dir: testRoot });
      const bin = join(root, 'bin');
      await Deno.mkdir(bin);

      try {
        await Deno.writeTextFile(
          join(bin, 'docker'),
          '#!/bin/sh\nif [ "$1" = fast ]; then exit 7; fi\n[ -t 0 ] && [ -t 1 ] || exit 10\nread -r answer\nprintf "terminal-answer:%s\\n" "$answer"\n',
          { mode: 0o755 },
        );

        let processModule = new URL('../src/infrastructure/process/runner.ts', import.meta.url)
          .href;

        if (delayed) {
          const supervisorSource = await Deno.readTextFile(
            new URL('../src/infrastructure/process/supervisor.ts', import.meta.url),
          );

          const marker = "  'ace_child=$!',";
          assert(supervisorSource.includes(marker));

          const instrumentedSupervisor = supervisorSource.replace(
            marker,
            `${marker}\n  'PATH=/usr/bin:/bin sleep 0.05',`,
          );

          const supervisorFile = join(root, 'delayed-supervisor.ts');
          await Deno.writeTextFile(supervisorFile, instrumentedSupervisor);

          const runnerSource = await Deno.readTextFile(new URL(processModule));
          const supervisorImport = "'@/infrastructure/process/supervisor.ts'";
          assert(runnerSource.includes(supervisorImport));

          const instrumentedRunner = runnerSource.replace(
            supervisorImport,
            JSON.stringify(new URL(`file://${supervisorFile}`).href),
          );

          const runnerFile = join(root, 'delayed-runner.ts');
          await Deno.writeTextFile(runnerFile, instrumentedRunner);
          processModule = new URL(`file://${runnerFile}`).href;
        }

        const owner = join(root, 'owner.ts');

        await Deno.writeTextFile(
          owner,
          `import { createProcessRunner } from ${JSON.stringify(processModule)};
      setTimeout(() => Deno.exit(12), 15000);
      const runner = createProcessRunner();
      for (let index = 0; index < 25; index++) {
        const fast = await runner.run({ executable: 'docker', argv: ['fast'], cwd: Deno.cwd(), env: Deno.env.toObject(), stdin: 'inherit', output: 'inherit', timeoutMs: 2000, signal: new AbortController().signal });
        if (fast.exitCode !== 7) Deno.exit(14);
      }
      const result = await createProcessRunner().run({ executable: 'docker', argv: ['exec'], cwd: Deno.cwd(), env: Deno.env.toObject(), stdin: 'inherit', output: 'inherit', timeoutMs: 2000, signal: new AbortController().signal });
      Deno.exit(result.timedOut || result.cancelled ? 13 : result.exitCode ?? 11);`,
        );

        const command = [
          Deno.execPath(),
          'run',
          '-A',
          '--config',
          new URL('../deno.json', import.meta.url).pathname,
          owner,
        ]
          .map(shellQuote)
          .join(' ');

        const result = await new Deno.Command('/bin/sh', {
          args: ['-c', `printf 'answer\\n' | script -q -e -c ${shellQuote(command)} /dev/null`],
          cwd: root,
          env: { PATH: `${bin}:${Deno.env.get('PATH')}` },
          stdout: 'piped',
          stderr: 'piped',
        }).output();

        const output = new TextDecoder().decode(result.stdout);
        assertEquals(result.code, 0, output + new TextDecoder().decode(result.stderr));
        assert(output.includes('terminal-answer:answer'), output);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

Deno.test('a controlling-terminal owner death still ends the Docker process group', async () => {
  if (!pty) {
    return;
  }

  const { testRoot } = await import('./helpers/testRoot.ts');
  const { shellQuote } = await import('@/infrastructure/process/request.ts');
  const root = await Deno.makeTempDir({ dir: testRoot });
  const bin = join(root, 'bin');
  await Deno.mkdir(bin);

  const pause = (ms: number) =>
    new Promise((done) => {
      setTimeout(done, ms);
    });

  const stat = async (pid: number) => {
    const result = await new Deno.Command('/bin/sh', {
      args: ['-c', 'cat "/proc/$1/stat" 2>/dev/null', 'app', String(pid)],
      stdout: 'piped',
      stderr: 'null',
    }).output();

    return result.success ? new TextDecoder().decode(result.stdout) : '';
  };

  let ownerPid = 0;
  let clientPid = 0;
  let pluginPid = 0;

  await Deno.writeTextFile(
    join(bin, 'docker'),
    `#!/bin/sh\necho $$ > client.pid\ntrap '' TERM\nsleep 3 &\necho $! > plugin.pid\nwait\n`,
    { mode: 0o755 },
  );

  const ownerFile = join(root, 'owner.ts');

  await Deno.writeTextFile(
    ownerFile,
    `import { createProcessRunner } from ${JSON.stringify(
      new URL('../src/infrastructure/process/runner.ts', import.meta.url).href,
    )};
    await Deno.writeTextFile('owner.pid', String(Deno.pid));
    setTimeout(() => Deno.exit(0), 6000);
    await createProcessRunner().run({ executable: 'docker', argv: ['exec'], cwd: Deno.cwd(), env: Deno.env.toObject(), stdin: 'inherit', output: 'inherit', timeoutMs: 5000, signal: new AbortController().signal });`,
  );

  const command = [
    Deno.execPath(),
    'run',
    '-A',
    '--config',
    new URL('../deno.json', import.meta.url).pathname,
    ownerFile,
  ]
    .map(shellQuote)
    .join(' ');

  const terminal = new Deno.Command('/bin/sh', {
    args: ['-c', `exec script -q -e -c ${shellQuote(`exec ${command}`)} /dev/null`],
    cwd: root,
    env: { PATH: `${bin}:${Deno.env.get('PATH')}` },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).spawn();

  try {
    const ready = Date.now() + 3000;

    while ((!ownerPid || !clientPid || !pluginPid) && Date.now() < ready) {
      [ownerPid, clientPid, pluginPid] = await Promise.all(
        ['owner', 'client', 'plugin'].map(async (name) =>
          Number(await Deno.readTextFile(join(root, `${name}.pid`)).catch(() => '')),
        ),
      );

      await pause(10);
    }

    assert(ownerPid && clientPid && pluginPid, 'terminal fixture did not start');
    let ancestor = ownerPid;

    while (ancestor !== Deno.pid && ancestor > 1) {
      ancestor = Number((await stat(ancestor)).split(') ')[1]?.split(' ')[1]);
    }

    assertEquals(ancestor, Deno.pid, 'only signal our recorded descendant');

    await new Deno.Command('/bin/sh', {
      args: ['-c', 'kill -s KILL "$1"', 'app', String(ownerPid)],
    }).output();

    await terminal.status;
    const until = Date.now() + 1000;

    while (((await stat(clientPid)) || (await stat(pluginPid))) && Date.now() < until) {
      await pause(10);
    }

    assertEquals(await stat(clientPid), '', 'Docker client survived terminal owner death');
    assertEquals(await stat(pluginPid), '', 'Docker plugin survived terminal owner death');
  } finally {
    await terminal.status;
    // The finite fixture also ends by itself on the red path. Do not signal an orphan.
    const until = Date.now() + 6500;

    while (
      ((ownerPid && (await stat(ownerPid))) ||
        (clientPid && (await stat(clientPid))) ||
        (pluginPid && (await stat(pluginPid)))) &&
      Date.now() < until
    ) {
      await pause(20);
    }

    assert(!clientPid || !(await stat(clientPid)), 'terminal fixture exceeded its deadline');
    await Deno.remove(root, { recursive: true });
  }
});

for (const mode of ['eof', 'bytes', 'open', 'backpressure', 'abort']) {
  Deno.test(`supervised Compose inherits non-terminal stdin (${mode})`, async () => {
    const { testRoot } = await import('./helpers/testRoot.ts');
    const root = await Deno.makeTempDir({ dir: testRoot });
    const bin = join(root, 'bin');
    await Deno.mkdir(bin);

    await Deno.writeTextFile(
      join(bin, 'docker'),
      '#!/bin/sh\n[ ! -t 0 ] || exit 10\ncase "$INPUT_MODE" in open|backpressure|abort) sleep 0.1 ;; *) cat ;; esac\nprintf "input-complete\\n"\n',
      { mode: 0o755 },
    );

    const ownerFile = join(root, 'owner.ts');

    await Deno.writeTextFile(
      ownerFile,
      `import { createCompose } from ${JSON.stringify(
        new URL('../src/docker/docker.ts', import.meta.url).href,
      )};
      import { StartComposeServices } from ${JSON.stringify(
        new URL('../src/docker/operations/startComposeServices.ts', import.meta.url).href,
      )};
      import { createProcessRunner } from ${JSON.stringify(
        new URL('../src/infrastructure/process/runner.ts', import.meta.url).href,
      )};
      import { resultOf } from ${JSON.stringify(new URL('./helpers/result.ts', import.meta.url).href)};
      setTimeout(() => Deno.exit(12), 5000);
      const controller = new AbortController();
      if (Deno.env.get('INPUT_MODE') === 'abort') setTimeout(() => controller.abort(), 1);
      const compose = createCompose({ runner: createProcessRunner({ sink: { write: () => Promise.resolve() } }), signal: controller.signal });
      const result = await resultOf(() => StartComposeServices.execute({ compose, invocation: { environment: Deno.env.toObject(), directory: Deno.cwd() }, services: ['web'], detached: false }));
      console.log(JSON.stringify(result));
      Deno.exit(0);`,
    );

    const owner = new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', '--config', new URL('../deno.json', import.meta.url).pathname, ownerFile],
      cwd: root,
      env: { PATH: `${bin}:${Deno.env.get('PATH')}`, INPUT_MODE: mode },
      stdin: 'piped',
      stdout: 'piped',
      stderr: 'piped',
    }).spawn();

    const input = owner.stdin.getWriter();
    let writing = Promise.resolve();

    try {
      if (mode === 'bytes') {
        await input.write(new TextEncoder().encode('piped input\n'));
      }

      if (mode === 'backpressure') {
        writing = input.write(new Uint8Array(1024 * 1024)).catch(() => undefined);
      }

      if (mode !== 'open' && mode !== 'backpressure') {
        await input.close();
      }

      const output = await owner.output();
      await writing;
      const text = new TextDecoder().decode(output.stdout);
      assertEquals(output.code, 0, text + new TextDecoder().decode(output.stderr));
      const result = JSON.parse(text);

      if (mode === 'abort') {
        assertEquals(result.errors, [{ id: 'operation_cancelled' }], text);

        return;
      }

      assert(result.success, text);
      assertEquals(result.data.exitCode, 0);
      assertEquals(
        result.data.stdout,
        mode === 'bytes' ? 'piped input\ninput-complete\n' : 'input-complete\n',
      );
    } finally {
      await input.close().catch(() => undefined);
      input.releaseLock();
      await owner.status;
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test('a supervised program adds no shell job line to its standard error', async () => {
  const written = { stdout: '', stderr: '' };
  const decoder = new TextDecoder();

  const runner = createProcessRunner({
    sink: {
      write: (bytes, source) => {
        written[source] += decoder.decode(bytes);

        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    },
  });

  const request = {
    executable: '/bin/sh',
    argv: ['-c', 'echo out; echo err >&2'],
    cwd: Deno.cwd(),
    env: {},
    stdin: 'closed' as const,
    timeoutMs: 10000,
    signal: new AbortController().signal,
    parentBound: true,
  };

  const captured = await runner.run({ ...request, output: 'capture' });

  assertEquals([captured.stdout, captured.stderr], ['out\n', 'err\n']);

  const streamed = await runner.run({ ...request, output: 'stream' });

  assertEquals(streamed.exitCode, 0);
  assertEquals(written, { stdout: 'out\n', stderr: 'err\n' });
});

// On macOS the shell and its job both put the job in its group, and when the two calls meet the
// kernel refuses one of them: about 25 in 1000 starts, 16 at a time, before the fix.
Deno.test(
  'a supervised program started many times at once gets only its own standard error',
  async () => {
    const runner = createProcessRunner();
    const others = new Set<string>();
    let started = 0;

    const startInTurn = async () => {
      while (started < 1000) {
        started += 1;

        const result = await runner.run({
          executable: '/bin/sh',
          argv: ['-c', 'echo err >&2'],
          cwd: Deno.cwd(),
          env: {},
          stdin: 'closed',
          output: 'capture',
          timeoutMs: 20000,
          signal: new AbortController().signal,
          parentBound: true,
        });

        if (result.stderr !== 'err\n') {
          others.add(result.stderr);
        }
      }
    };

    await Promise.all(Array.from({ length: 16 }, startInTurn));

    assertEquals([started, [...others]], [1000, []]);
  },
);
