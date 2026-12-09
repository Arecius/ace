import { assertEquals } from '@std/assert';
import { parseArguments } from '@/cli/arguments.ts';

Deno.test('workspace options retain repository branch argv and reject ambiguous repeats', () => {
  const parsed = parseArguments([
    'workspace',
    'create',
    'red',
    '--services',
    'web,db',
    '--branch',
    'backend:topic/name',
    '--branch',
    'frontend:ui',
  ]);

  assertEquals(parsed.success, true);

  if (parsed.success) {
    assertEquals(parsed.data.services, ['web', 'db']);
    assertEquals(parsed.data.branches, { backend: 'topic/name', frontend: 'ui' });
  }

  assertEquals(
    parseArguments([
      'workspace',
      'create',
      'red',
      '--branch',
      'backend:a',
      '--branch',
      'backend:b',
    ]),
    {
      success: false,
      errors: [{ id: 'arguments_invalid' }],
      problem: '--branch names backend twice.',
      command: ['workspace', 'create', 'red'],
    },
  );

  const literal = parseArguments(['plan', 'task', 'args', '--', '--unknown', '$(literal)']);
  assertEquals(literal.success, true);

  if (literal.success) {
    assertEquals(literal.data.forwarded, ['--unknown', '$(literal)']);
  }
});

Deno.test('the removed project selectors are unknown options', () => {
  for (const args of [
    ['up', '--project', 'some-id'],
    ['up', '--project=some-id'],
    ['up', '-p', 'some-id'],
  ]) {
    assertEquals(
      parseArguments(args),
      {
        success: false,
        errors: [{ id: 'arguments_invalid' }],
        problem: args[1] === '-p' ? 'Unknown option -p.' : 'Unknown option --project.',
        command: ['up'],
      },
      args.join(' '),
    );
  }
});

Deno.test('arguments meant for a task or a container are passed through unread', () => {
  const cases: [string[], string[], string[]][] = [
    [
      ['run', 'test', '--', '--services', '--profile=', '-w'],
      ['run', 'test'],
      ['--services', '--profile=', '-w'],
    ],
    [
      ['exec', 'web', '--', 'ls', '--profile', ''],
      ['exec', 'web'],
      ['ls', '--profile', ''],
    ],
    [
      ['exec', 'web', 'ls', '--services'],
      ['exec', 'web'],
      ['ls', '--services'],
    ],
    [
      ['exec', 'web', 'sh', '--tail=', '-w='],
      ['exec', 'web'],
      ['sh', '--tail=', '-w='],
    ],
    [['compose', 'logs', '--tail'], ['compose'], ['logs', '--tail']],
    [
      ['deploy', 'homelab', 'main', '--', '--set', '--root='],
      ['deploy', 'homelab', 'main'],
      ['--set', '--root='],
    ],
  ];

  for (const [args, command, forwarded] of cases) {
    const parsed = parseArguments(args);

    assertEquals(parsed.success, true, JSON.stringify(args));

    if (parsed.success) {
      assertEquals(parsed.data.command, command, JSON.stringify(args));
      assertEquals(parsed.data.forwarded, forwarded, JSON.stringify(args));
    }
  }
});

Deno.test('a value that is empty after = or starts with a dash is still a value', () => {
  const parsed = parseArguments(['up', '--set', 'EMPTY=', '--set=FLAG=--json', '--root=-folder']);

  assertEquals(parsed.success, true);

  if (parsed.success) {
    assertEquals(parsed.data.sets, { EMPTY: '', FLAG: '--json' });
    assertEquals(parsed.data.root, '-folder');
    assertEquals(parsed.data.json, false);
  }
});

Deno.test('of an option that takes one value, the last one given wins', () => {
  const parsed = parseArguments([
    'logs',
    '-w',
    'red',
    '--workspace',
    'blue',
    '--tail=1',
    '--tail=2',
  ]);

  assertEquals(parsed.success, true);

  if (parsed.success) {
    assertEquals(parsed.data.workspace, 'blue');
    assertEquals(parsed.data.tail, 2);
  }
});
