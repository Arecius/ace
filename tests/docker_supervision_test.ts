import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import { fakeStack } from './helpers/fake-docker.ts';

// Match the existing terminal tests: util-linux script provides the controlling terminal.
const pty =
  Deno.build.os === 'linux' &&
  new Deno.Command('/bin/sh', {
    args: ['-c', 'script --version | grep -q util-linux'],
    stdout: 'null',
    stderr: 'null',
  }).outputSync().success;

// Only the process module constructs Docker requests or spawns variable executables. The two
// existing host probes run a literal shell; they cannot be used as another Docker runner.
Deno.test('Docker spawns and requests have one supervised construction boundary', async () => {
  const root = new URL('../src/', import.meta.url).pathname;
  const violations: string[] = [];

  async function scan(folder: string): Promise<void> {
    for await (const entry of Deno.readDir(folder)) {
      const path = join(folder, entry.name);

      if (entry.isDirectory) {
        await scan(path);
      } else if (entry.name.endsWith('.ts') && path !== join(root, 'infrastructure/process.ts')) {
        const source = await Deno.readTextFile(path);
        const hostProbe = ['ops/checks.ts', 'cli/ops.ts'].some((file) => path === join(root, file));

        const commands = [...source.matchAll(/new\s+Deno\s*\.\s*Command\s*\(/g)];
        const shellCommands = [...source.matchAll(/new\s+Deno\s*\.\s*Command\s*\(\s*'\/bin\/sh'/g)];

        if (
          /executable\s*:\s*['"`](?:[^'"`]*\/)?docker['"`]/.test(source) ||
          /\.spawn\s*\(/.test(source) ||
          (commands.length > 0 && (!hostProbe || commands.length !== shellCommands.length))
        ) {
          violations.push(path.slice(root.length));
        }
      }
    }
  }

  await scan(root);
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
      trace: { invocationId: 'app', projectId: null, workspaceId: null, report: {}, emit() {} },
    });

    await docker.command(['info']);
    await docker.command(['rm', '--force', 'app']);

    for (const verb of ['config', 'up', 'down', 'run', 'exec', 'logs']) {
      await compose.command({
        invocation: { prefix: ['compose'], environment: {}, directory: Deno.cwd() },
        argv: [verb],
      });
    }

    assert(stack.requests.length >= 8);

    for (const request of stack.requests) {
      assertEquals(request.parentBound, true, request.argv.join(' '));
      assertEquals(request.group, true, request.argv.join(' '));
    }
  },
);

Deno.test('supervised Docker keeps terminal input and output in the foreground', async () => {
  if (!pty) {
    return;
  }

  const { testRoot } = await import('./helpers/test-root.ts');
  const { shellQuote } = await import('@/infrastructure/process.ts');
  const root = await Deno.makeTempDir({ dir: testRoot });
  const bin = join(root, 'bin');
  await Deno.mkdir(bin);

  try {
    await Deno.writeTextFile(
      join(bin, 'docker'),
      '#!/bin/sh\nif [ "$1" = fast ]; then exit 7; fi\n[ -t 0 ] && [ -t 1 ] || exit 10\nread -r answer\nprintf "terminal-answer:%s\\n" "$answer"\n',
      { mode: 0o755 },
    );

    const owner = join(root, 'owner.ts');

    await Deno.writeTextFile(
      owner,
      `import { createProcessRunner } from ${JSON.stringify(new URL('../src/infrastructure/process.ts', import.meta.url).href)};
      setTimeout(() => Deno.exit(12), 15000);
      const runner = createProcessRunner();
      for (let index = 0; index < 25; index++) {
        const fast = await runner.run({ executable: 'docker', argv: ['fast'], cwd: Deno.cwd(), env: Deno.env.toObject(), stdin: 'inherit', output: 'inherit', timeoutMs: 2000, signal: new AbortController().signal });
        if (!fast.success || fast.data.exitCode !== 7) Deno.exit(14);
      }
      const result = await createProcessRunner().run({ executable: 'docker', argv: ['exec'], cwd: Deno.cwd(), env: Deno.env.toObject(), stdin: 'inherit', output: 'inherit', timeoutMs: 2000, signal: new AbortController().signal });
      Deno.exit(result.success ? result.data.exitCode ?? 11 : 13);`,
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
});

Deno.test('a controlling-terminal owner death still ends the Docker process group', async () => {
  if (!pty) {
    return;
  }

  const { testRoot } = await import('./helpers/test-root.ts');
  const { shellQuote } = await import('@/infrastructure/process.ts');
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
    `import { createProcessRunner } from ${JSON.stringify(new URL('../src/infrastructure/process.ts', import.meta.url).href)};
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
    const { testRoot } = await import('./helpers/test-root.ts');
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
      `import { createCompose } from ${JSON.stringify(new URL('../src/infrastructure/compose.ts', import.meta.url).href)};
      import { createProcessRunner } from ${JSON.stringify(new URL('../src/infrastructure/process.ts', import.meta.url).href)};
      setTimeout(() => Deno.exit(12), 5000);
      const controller = new AbortController();
      if (Deno.env.get('INPUT_MODE') === 'abort') setTimeout(() => controller.abort(), 1);
      const compose = createCompose({ runner: createProcessRunner(), signal: controller.signal, trace: { invocationId: 'app', report: {}, emit() {} } });
      const result = await compose.command({ invocation: { prefix: ['compose'], environment: Deno.env.toObject(), directory: Deno.cwd() }, argv: ['up', 'web'], stdin: 'inherit', timeoutMs: null });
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
        assertEquals(result.errors, ['operation_cancelled'], text);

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
