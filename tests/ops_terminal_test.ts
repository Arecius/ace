import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { foregroundStart, jobSignal, shellQuote } from '@/infrastructure/process.ts';
import { createProject } from './helpers/derived-project.ts';

// These drive Ace on a real terminal, a pty from util-linux `script`, because a script in a group
// of its own and a question on stdin behave differently there than on a pipe.
const pty =
  Deno.build.os === 'linux' &&
  new Deno.Command('/bin/sh', {
    args: ['-c', 'script --version | grep -q util-linux'],
    stdout: 'null',
    stderr: 'null',
  }).outputSync().success;

const source = dirname(dirname(fromFileUrl(import.meta.url)));
const decoder = new TextDecoder();

const manifest = [
  'deploy:',
  '  homelab:',
  '    script: scripts/backup.sh',
  '    ops:',
  '      backup: { script: scripts/backup.sh }',
  '      answer: { script: scripts/answer.sh, readOnly: true }',
  '      ask: { script: scripts/answer.sh }',
  '      follow: { script: scripts/follow.sh, readOnly: true }',
  '      prompt: { script: scripts/prompt.sh, readOnly: true }',
  '      device: { script: scripts/device.sh, readOnly: true }',
  '      failing: { script: scripts/failing.sh, readOnly: true }',
  '      plain: { script: scripts/plain.sh, readOnly: true }',
  '      slow: { script: scripts/slow.sh, readOnly: true, timeoutSeconds: 1 }',
  '      catches: { script: scripts/catches.sh, readOnly: true }',
  '      output: { script: scripts/output.sh, readOnly: true }',
  '      ignores: { script: scripts/ignores.sh, readOnly: true, timeoutSeconds: 1 }',
  '      leaves: { script: scripts/leaves.sh, readOnly: true, timeoutSeconds: 2 }',
  '      own129: { script: scripts/own129.sh, readOnly: true }',
  '      own130: { script: scripts/own130.sh, readOnly: true }',
  '      shows: { script: scripts/shows.sh, readOnly: true }',
];

// Names the shells around a task use, or might, set as a project's own variables.
const inherited = ['cut', 'tries', 'status', 'stopped', 'job', 'name', 'group', 'foreground'];

async function terminalProject(name: string) {
  const { base, project } = await createProject(name, manifest);
  const written = join(base, 'written');
  const mark = join(base, 'ran');
  const signals = join(base, 'signals');
  const pids = join(base, 'pids');

  const scripts = {
    'backup.sh': `#!/bin/sh\n# ace: Back up.\necho "ran $*" >> ${mark}\necho backed up`,
    'answer.sh': `#!/bin/sh\n# ace: Reads an answer.\nread answer\necho "got $answer"`,
    'prompt.sh': `#!/bin/sh\n# ace: Prompts.\nprintf 'Name: ' >&2\nread name\necho "hello $name"`,
    'device.sh': [
      '#!/bin/sh',
      '# ace: Prompts the way ssh and sudo do.',
      "printf 'Password: ' > /dev/tty",
      'read secret < /dev/tty',
      'echo "read $(printf %s "$secret" | wc -c | tr -d " ") characters"',
      '[ -t 1 ] && echo "stdout is a terminal"',
      '[ -t 2 ] && echo "stderr is a terminal"',
      'exit 0',
    ].join('\n'),
    'failing.sh': `#!/bin/sh\nsleep 77 </dev/null >/dev/null 2>&1 &\necho "$!" > ${pids}\nexit 4`,
    'plain.sh': `#!/bin/sh\nsleep 77 &\necho "$!" > ${pids}\necho following\nwait`,
    'slow.sh': `#!/bin/sh\nsleep 77 &\nprintf '%s\\n%s\\n' "$$" "$!" > ${pids}\nwait`,
    'catches.sh': `#!/bin/sh\ntrap 'exit 7' INT\necho following\nsleep 77 &\nwait`,
    'output.sh': '#!/bin/sh\necho to-stdout\necho to-stderr >&2\nsleep 1',
    // Both outlast a TERM. They are bounded, so a run that fails here leaves nothing behind.
    'ignores.sh': [
      '#!/bin/sh',
      'trap "" TERM',
      'sleep 41 &',
      `printf '%s\\n%s\\n' "$$" "$!" > ${pids}`,
      'turns=0',
      'while [ "$turns" -lt 40 ]; do sleep 1; turns=$((turns + 1)); done',
    ].join('\n'),
    'leaves.sh': `#!/bin/sh\ntrap "" TERM\nsleep 43 &\necho "$!" > ${pids}\nexit 4`,
    'own129.sh': '#!/bin/sh\nexit 129',
    'own130.sh': '#!/bin/sh\nexit 130',
    'shows.sh': `#!/bin/sh\necho "seen ${inherited.map((key) => `${key}=$${key}`).join(' ')}"`,
    'follow.sh': [
      '#!/bin/sh',
      '# ace: Follows output.',
      `trap 'echo TERM >> ${signals}; exit 143' TERM`,
      `trap 'echo INT >> ${signals}; exit 130' INT`,
      'sleep 30 &',
      'child=$!',
      `printf '%s\\n%s\\n' "$$" "$child" > ${pids}`,
      'echo following',
      'wait',
    ].join('\n'),
  };

  await Deno.mkdir(join(project, 'scripts'));

  for (const [file, text] of Object.entries(scripts)) {
    await Deno.writeTextFile(join(project, 'scripts', file), `${text}\n`);
    await Deno.chmod(join(project, 'scripts', file), 0o755);
  }

  return { project, mark, signals, pids, written };
}

// Ace on a pty: what it prints arrives through `seen`, what is written to `type` is what a person
// would type, and `end` gives the exit code it printed last. The shell around Ace shares its group,
// so it traps Ctrl-C to live to print that code. `after` follows Ace's command, for a redirection.
function onTerminal(project: string, args: string[], before = '', after = '') {
  const ace = [
    Deno.execPath(),
    'run',
    '--no-prompt',
    '--allow-all',
    '--config',
    join(source, 'deno.json'),
    join(source, 'src', 'cli.ts'),
    ...args,
  ]
    .map(shellQuote)
    .join(' ');

  const child = new Deno.Command('/bin/sh', {
    args: [
      '-c',
      'exec script -qfc "$0" /dev/null',
      `trap : INT; ${before}${ace}${after}; echo "ace-exit=$?"`,
    ],
    cwd: project,
    env: { SHELL: '/bin/sh' },
    stdin: 'piped',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();

  const keyboard = child.stdin.getWriter();
  let output = '';

  const reading = (async () => {
    for await (const chunk of child.stdout) {
      output += decoder.decode(chunk);
    }
  })();

  const seen = async (text: string) => {
    const deadline = Date.now() + 60000;

    while (!output.includes(text)) {
      assert(Date.now() < deadline, `never saw ${text} in: ${output}`);

      await new Promise((done) => {
        setTimeout(done, 20);
      });
    }
  };

  const type = (text: string) => keyboard.write(new TextEncoder().encode(text));

  const end = async () => {
    await seen('ace-exit=');
    await keyboard.close();
    await reading;
    await child.stderr.cancel();
    await child.status;

    return {
      code: Number(/ace-exit=(\d+)/.exec(output)?.[1]),
      output: output.replaceAll('\r', ''),
    };
  };

  return { seen, type, end };
}

// Whether any pid in the file is alive. A process may take a moment to go.
async function running(file: string): Promise<boolean> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const probe = await new Deno.Command('/bin/sh', {
      args: [
        '-c',
        'for pid in $(cat "$0"); do kill -0 "$pid" 2>/dev/null && exit 0; done; exit 1',
        file,
      ],
    }).output();

    if (!probe.success) {
      return false;
    }

    await new Promise((done) => {
      setTimeout(done, 100);
    });
  }

  return true;
}

const ran = (mark: string) => Deno.readTextFile(mark).catch(() => '');
const question = 'Run backup on homelab? [y/N]';

for (const answer of ['y', 'yes', ' YES ', 'Y']) {
  Deno.test({
    name: `the answer ${JSON.stringify(answer)} runs the task`,
    ignore: !pty,
    fn: async () => {
      const { project, mark } = await terminalProject('ops-terminal-yes');
      const ace = onTerminal(project, ['ops', 'homelab', 'backup', '--', '--dry-run']);

      await ace.seen(question);
      await ace.type(`${answer}\n`);

      const { code, output } = await ace.end();

      assertEquals(code, 0, output);
      assertStringIncludes(output, 'backed up');
      assertEquals(await ran(mark), 'ran --dry-run\n');
    },
  });
}

for (const answer of ['n', '', 'no', 'yep', 'y'.repeat(100)]) {
  Deno.test({
    name: `the answer ${JSON.stringify(answer.slice(0, 8))} stops the task`,
    ignore: !pty,
    fn: async () => {
      const { project, mark } = await terminalProject('ops-terminal-no');
      const ace = onTerminal(project, ['ops', 'homelab', 'backup']);

      await ace.seen(question);
      await ace.type(`${answer}\n`);

      const { code, output } = await ace.end();

      assertEquals(code, 3, output);
      assertStringIncludes(output, 'ops_declined');
      assertEquals(await ran(mark), '');
    },
  });
}

Deno.test({
  name: 'ctrl-d at the question stops the task',
  ignore: !pty,
  fn: async () => {
    const { project, mark } = await terminalProject('ops-terminal-eof');
    const ace = onTerminal(project, ['ops', 'homelab', 'backup']);

    await ace.seen(question);
    await ace.type('\u0004');

    const { code, output } = await ace.end();

    assertEquals(code, 3, output);
    assertEquals(await ran(mark), '');
  },
});

Deno.test({
  name: 'ctrl-c at the question exits 130 and runs nothing',
  ignore: !pty,
  fn: async () => {
    const { project, mark } = await terminalProject('ops-terminal-question-interrupt');
    const ace = onTerminal(project, ['ops', 'homelab', 'backup']);

    await ace.seen(question);
    await ace.type('\u0003');

    const { code, output } = await ace.end();

    assertEquals(code, 130, output);
    assertEquals(await ran(mark), '');
  },
});

Deno.test({
  name: '--yes skips the question on a terminal',
  ignore: !pty,
  fn: async () => {
    const { project, mark } = await terminalProject('ops-terminal-flag');
    const { code, output } = await onTerminal(project, ['ops', 'homelab', 'backup', '--yes']).end();

    assertEquals(code, 0, output);
    assertFalse(output.includes(question));
    assertEquals(await ran(mark), 'ran \n');
  },
});

Deno.test({
  name: '--json on a terminal is refused rather than asked',
  ignore: !pty,
  fn: async () => {
    const { project, mark } = await terminalProject('ops-terminal-json');

    const { code, output } = await onTerminal(project, [
      'ops',
      'homelab',
      'backup',
      '--json',
    ]).end();

    assertEquals(code, 2, output);
    assertStringIncludes(output, 'ops_confirmation_required');
    assertEquals(await ran(mark), '');
  },
});

Deno.test({
  name: 'a plan on a terminal says it would ask, and with --json that it would be refused',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-plan');
    const plain = await onTerminal(project, ['plan', 'ops', 'homelab', 'backup']).end();

    assertEquals(plain.code, 0, plain.output);
    assertStringIncludes(plain.output, 'asks first');

    const json = await onTerminal(project, ['plan', 'ops', 'homelab', 'backup', '--json']).end();

    assertEquals(json.code, 0, json.output);
    assertStringIncludes(json.output, '"wouldRefuse":"ops_confirmation_required"');
  },
});

Deno.test({
  name: 'the answer takes one line and the script reads the next',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-next-line');
    const ace = onTerminal(project, ['ops', 'homelab', 'ask']);

    await ace.seen('Run ask on homelab? [y/N]');
    await ace.type('y\nthe next line\n');

    const { code, output } = await ace.end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'got the next line');
  },
});

Deno.test({
  name: 'a read-only task never asks and a script reads the terminal',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-read');
    const ace = onTerminal(project, ['ops', 'homelab', 'answer']);

    await ace.type('typed by hand\n');

    const { code, output } = await ace.end();

    assertEquals(code, 0, output);
    assertFalse(output.includes('[y/N]'));
    assertStringIncludes(output, 'got typed by hand');
  },
});

Deno.test({
  name: 'a prompt with no newline shows before the answer is typed',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-prompt');
    const ace = onTerminal(project, ['ops', 'homelab', 'prompt']);

    await ace.seen('Name: ');
    await ace.type('someone\n');

    const { code, output } = await ace.end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'hello someone');
  },
});

Deno.test({
  name: 'tostop on the terminal does not stop a script',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-tostop');
    const ace = onTerminal(project, ['ops', 'homelab', 'answer'], 'stty tostop; ');

    await ace.type('still here\n');

    const { code, output } = await ace.end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'got still here');
  },
});

Deno.test({
  name: 'ctrl-c reaches a following script once, ends its children and exits 130',
  ignore: !pty,
  fn: async () => {
    const { project, signals, pids } = await terminalProject('ops-terminal-interrupt');
    const ace = onTerminal(project, ['ops', 'homelab', 'follow']);

    await ace.seen('following');
    await ace.type('\u0003');

    const { code, output } = await ace.end();

    assertEquals(code, 130, output);
    assertEquals(await Deno.readTextFile(signals), 'INT\n');
    assertFalse(await running(pids));
  },
});

Deno.test({
  name: 'a program that prompts on /dev/tty works, with the terminal on stdout',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-device');
    const ace = onTerminal(project, ['ops', 'homelab', 'device']);

    await ace.seen('Password: ');
    await ace.type('hunter2\n');

    const { code, output } = await ace.end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'read 7 characters');
    assertStringIncludes(output, 'stdout is a terminal');
    assertStringIncludes(output, 'stderr is a terminal');
  },
});

Deno.test({
  name: 'with --json there is no /dev/tty, and the task still reaches its end',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-device-json');
    const ace = onTerminal(project, ['ops', 'homelab', 'device', '--json', '--quiet']);

    const { code, output } = await ace.end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'read 0 characters');
    assertStringIncludes(output, '"operation":"Ops.Run"');
  },
});

// With `tostop`, a process writing to the terminal from outside its foreground job is stopped. Any
// of these has Ace relay output, so Ace must stay in the foreground.
const relays: { name: string; args: string[]; after: (file: string) => string; shown: string[] }[] =
  [
    {
      name: '--json',
      args: ['--json'],
      after: () => '',
      shown: ['to-stdout', 'to-stderr', '"operation":"Ops.Run"'],
    },
    {
      name: 'stdout redirected',
      args: [],
      after: (file) => ` > ${file}`,
      shown: ['to-stderr'],
    },
    {
      name: 'stderr redirected',
      args: [],
      after: (file) => ` 2> ${file}`,
      shown: ['to-stdout'],
    },
  ];

for (const { name, args, after, shown } of relays) {
  Deno.test({
    name: `with tostop and ${name} a task reaches its end`,
    ignore: !pty,
    fn: async () => {
      const { project, written } = await terminalProject('ops-terminal-relay');

      const { code, output } = await onTerminal(
        project,
        ['ops', 'homelab', 'output', ...args],
        'stty tostop; ',
        after(written),
      ).end();

      assertEquals(code, 0, output);
      assertFalse(output.includes('Stopped'), output);
      shown.forEach((text) => assertStringIncludes(output, text));

      if (after(written)) {
        const file = await Deno.readTextFile(written);

        assertStringIncludes(file, name.startsWith('stdout') ? 'to-stdout' : 'to-stderr');
      }
    },
  });

  Deno.test({
    name: `with tostop and ${name} a failing task exits 5`,
    ignore: !pty,
    fn: async () => {
      const { project, written } = await terminalProject('ops-terminal-relay-failing');

      const { code, output } = await onTerminal(
        project,
        ['ops', 'homelab', 'failing', ...args],
        'stty tostop; ',
        after(written),
      ).end();

      assertEquals(code, 5, output);
    },
  });

  Deno.test({
    name: `with tostop and ${name} a script still reads stdin`,
    ignore: !pty,
    fn: async () => {
      const { project, written } = await terminalProject('ops-terminal-relay-read');

      const ace = onTerminal(
        project,
        ['ops', 'homelab', 'answer', ...args],
        'stty tostop; ',
        after(written),
      );

      await ace.type('typed by hand\n');

      const { code, output } = await ace.end();

      assertEquals(code, 0, output);

      const file = await Deno.readTextFile(written).catch(() => '');

      assertStringIncludes(output + file, 'got typed by hand');
    },
  });
}

Deno.test({
  name: 'with tostop on a plain terminal a task writes both streams itself',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-relay-none');

    const { code, output } = await onTerminal(
      project,
      ['ops', 'homelab', 'output'],
      'stty tostop; ',
    ).end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'to-stdout');
    assertStringIncludes(output, 'to-stderr');
  },
});

Deno.test({
  name: 'ctrl-c with --json ends the script and its children and exits 130',
  ignore: !pty,
  fn: async () => {
    const { project, pids } = await terminalProject('ops-terminal-relay-interrupt');
    const ace = onTerminal(project, ['ops', 'homelab', 'follow', '--json'], 'stty tostop; ');

    await ace.seen('following');
    await ace.type('\u0003');

    const { code, output } = await ace.end();

    assertEquals(code, 130, output);
    assertFalse(await running(pids));
  },
});

// Whatever a shell does at `fg`, a job left without the terminal must not wait out its deadline.
Deno.test({
  name: 'a job that never gets the terminal gives up and says so',
  ignore: !pty,
  fn: async () => {
    const { project, mark } = await terminalProject('ops-terminal-never-foreground');
    const task = join(project, 'scripts', 'backup.sh');
    const held = join(project, 'held.sh');
    const shell = foregroundStart([task])[1];

    assertStringIncludes(shell, 'fg >/dev/null');
    await Deno.writeTextFile(held, shell.replace('fg >/dev/null', 'wait "$ace_job"'));

    const child = new Deno.Command('/bin/sh', {
      args: ['-c', 'exec script -qfc "$0" /dev/null', `/bin/sh ${held} ${task}; echo "held=$?"`],
      env: { SHELL: '/bin/sh' },
      stdin: 'piped',
      stdout: 'piped',
      stderr: 'null',
    }).spawn();

    const stall = setTimeout(() => child.kill('SIGKILL'), 20000);
    const output = decoder.decode((await child.output()).stdout);

    clearTimeout(stall);
    await child.stdin.close();

    assertStringIncludes(output, 'held=125');
    assertStringIncludes(output, 'never got the terminal');
    assertEquals(await ran(mark), '');
  },
});

Deno.test({
  name: 'ctrl-c ends a child that ignores it',
  ignore: !pty,
  fn: async () => {
    const { project, pids } = await terminalProject('ops-terminal-interrupt-child');
    const ace = onTerminal(project, ['ops', 'homelab', 'plain']);

    await ace.seen('following');
    await ace.type('\u0003');

    const { code, output } = await ace.end();

    assertEquals(code, 130, output);
    assertFalse(await running(pids));
  },
});

Deno.test({
  name: 'ctrl-c exits 130 whatever a script that catches it exits with',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-catches');
    const ace = onTerminal(project, ['ops', 'homelab', 'catches']);

    await ace.seen('following');
    await ace.type('\u0003');

    const { code, output } = await ace.end();

    assertEquals(code, 130, output);
  },
});

Deno.test({
  name: 'a failing task on a terminal ends its children',
  ignore: !pty,
  fn: async () => {
    const { project, pids } = await terminalProject('ops-terminal-failing');
    const { code, output } = await onTerminal(project, ['ops', 'homelab', 'failing']).end();

    assertEquals(code, 5, output);
    assertStringIncludes(output, 'Exited with code 4.');
    assertFalse(await running(pids));
  },
});

Deno.test({
  name: 'a timeout on a terminal ends the script and its children',
  ignore: !pty,
  fn: async () => {
    const { project, pids } = await terminalProject('ops-terminal-timeout');
    const { code, output } = await onTerminal(project, ['ops', 'homelab', 'slow']).end();

    assertEquals(code, 124, output);
    assertFalse(await running(pids));
  },
});

Deno.test({
  name: 'ace can still print after a task held the terminal, with tostop set',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-after');

    const { code, output } = await onTerminal(
      project,
      ['ops', 'homelab', 'failing'],
      'stty tostop; ',
    ).end();

    assertEquals(code, 5, output);
    assertStringIncludes(output, 'ops_failed');
  },
});

// Each of these once had Ace signal its own group from the shell's `sleep`, which took about half
// of the runs, so several run at once.
const raced = [0, 1, 2, 3];

Deno.test({
  name: 'a timeout ends a script that ignores TERM after its leader has gone',
  ignore: !pty,
  fn: async () => {
    await Promise.all(
      raced.map(async (run) => {
        const { project, pids } = await terminalProject(`ops-terminal-ignores-${run}`);
        const { code, output } = await onTerminal(project, ['ops', 'homelab', 'ignores']).end();

        assertEquals(code, 124, output);
        assertStringIncludes(output, 'operation_timeout');
        assertFalse(await running(pids));
      }),
    );
  },
});

Deno.test({
  name: 'a timeout ends a child left by a script that failed',
  ignore: !pty,
  fn: async () => {
    await Promise.all(
      raced.map(async (run) => {
        const { project, pids } = await terminalProject(`ops-terminal-leaves-${run}`);
        const { code, output } = await onTerminal(project, ['ops', 'homelab', 'leaves']).end();

        assertEquals(code, 124, output);
        assertStringIncludes(output, 'operation_timeout');
        assertFalse(await running(pids));
      }),
    );
  },
});

const idle = (command: string) =>
  new Deno.Command('/bin/sh', {
    args: ['-c', command],
    detached: true,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'null',
  }).spawn();

// A stand-in for Ace with a group of its own runs the signalling script at a group the test names,
// which is its own for `own`. It says whether it lived. It tells a process of the test's as the shell.
async function survives(target: string, given?: Deno.ChildProcess): Promise<boolean> {
  const shell = given ?? idle('exec sleep 49');

  const standIn = new Deno.Command('/bin/sh', {
    args: [
      '-c',
      [
        'trap "echo ended" TERM',
        'case "$1" in own) target=$$ ;; *) target=$1 ;; esac',
        '/bin/sh -c "$2" "$3" TERM "$target"',
        'echo lived',
      ].join('\n'),
      'stand-in',
      target,
      jobSignal,
      String(shell.pid),
    ],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    detached: true,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'null',
  }).output();

  const { stdout } = await standIn;

  if (!given) {
    await shell.output();
  }

  return decoder.decode(stdout) === 'lived\n';
}

Deno.test('the signal goes to no group but the one recorded', async () => {
  // Not the group of the program signalling, which is Ace's.
  assert(await survives('own'));

  const group = idle('sleep 51 &\necho "$!"\nexec sleep 53');
  let ended = false;

  group.status.then(() => {
    ended = true;
  });

  // Nothing that is no group of its own: `kill -1` is every process there is.
  for (const target of ['', '0', '1', '01', '12 13', '-1', 'x']) {
    assert(await survives(target));
  }

  assertFalse(ended);

  // The recorded group is ended.
  assert(await survives(String(group.pid)));
  assertEquals((await group.output()).signal, 'SIGTERM');
});

Deno.test(
  'the signal is not sent to the group of the shell, when the shell leads one',
  async () => {
    const member = [
      'trap : TERM',
      'sleep 55 &',
      'member=$!',
      'echo ready',
      'wait',
      'sleep 0.3',
      'kill -0 "$member" 2>/dev/null && echo kept',
      'kill "$member"',
    ].join('\n');

    const shell = idle(member);
    const reader = shell.stdout.getReader();

    await reader.read();
    assert(await survives(String(shell.pid), shell));
    assertEquals(decoder.decode((await reader.read()).value), 'kept\n');
    await reader.cancel();
    await shell.status;
  },
);

for (const [task, code] of [
  ['own129', 129],
  ['own130', 130],
] as const) {
  Deno.test({
    name: `a script that exits ${code} itself on a terminal failed, and nobody cancelled it`,
    ignore: !pty,
    fn: async () => {
      const { project } = await terminalProject(`ops-terminal-${task}`);
      const ace = onTerminal(project, ['ops', 'homelab', task]);
      const ended = await ace.end();

      assertEquals(ended.code, 5, ended.output);
      assertStringIncludes(ended.output, `Exited with code ${code}.`);
    },
  });
}

Deno.test({
  name: 'variables of the host or a project neither steer a terminal task nor change for it',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-variables');
    const given = inherited.map((name) => `${name}=1`);

    const { code, output } = await onTerminal(
      project,
      ['ops', 'homelab', 'shows'],
      `${given.join(' ')} `,
    ).end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, `seen ${given.join(' ')}`);
  },
});

Deno.test({
  name: 'the record of a job stays out of the task and leaves nothing behind',
  ignore: !pty,
  fn: async () => {
    const { project } = await terminalProject('ops-terminal-record');
    const folder = join(project, 'temp');
    const script = join(project, 'scripts', 'shows.sh');

    await Deno.mkdir(folder);
    await Deno.writeTextFile(script, '#!/bin/sh\necho "record=[$ACE_JOB_RECORD]"\n');

    const { code, output } = await onTerminal(
      project,
      ['ops', 'homelab', 'shows'],
      `TMPDIR=${folder} `,
    ).end();

    assertEquals(code, 0, output);
    assertStringIncludes(output, 'record=[]');
    assertEquals(await Array.fromAsync(Deno.readDir(folder)), []);
  },
});
