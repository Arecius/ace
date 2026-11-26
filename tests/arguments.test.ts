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
