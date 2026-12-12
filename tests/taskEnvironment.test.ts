import { createCompose } from '@/docker/docker.ts';
import { ExecComposeService } from '@/docker/operations/execComposeService.ts';
import { recordingRunner } from '@/docker/tests/recordingRunner.ts';
import { assertEquals, assertThrows } from '@std/assert';
import { join } from '@std/path';
import { fail, Rejection, succeed } from '@/core/operation.ts';
import { parseDotenv } from '@/core/dotenv.ts';
import { resolveTaskEnvironment } from '@/tasks/lib/environment.ts';
import { loadEnvironmentFiles } from '@/tasks/queries/environmentFiles.ts';
import { outcome } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';
import { testRoot } from './helpers/testRoot.ts';

async function temporaryRoot(): Promise<string> {
  await Deno.mkdir(testRoot, { recursive: true });

  return Deno.makeTempDir({ dir: testRoot, prefix: 'p4-environment-' });
}

Deno.test('parseDotenv keeps dollar signs and command substitution literal', () => {
  const parsed = parseDotenv(
    ['A=a$b', `B=\${HOME}`, 'C="x$(whoami)y"', "D='$USER'", 'E=`id`'].join('\n'),
  );

  assertEquals(parsed, { A: 'a$b', B: `\${HOME}`, C: 'x$(whoami)y', D: '$USER', E: '`id`' });
});

Deno.test('parseDotenv accepts blank lines, comments, export and quoted values', () => {
  const parsed = parseDotenv(
    [
      '# leading comment',
      '',
      '  # indented comment',
      'PLAIN=value # trailing comment',
      'HASH=a#b',
      'EMPTY=',
      'SPACED =  padded  ',
      'export EXPORTED=yes',
      'SINGLE=\'keeps \\n and "quotes"\'',
      'DOUBLE="line\\nbreak \\"quoted\\" back\\\\slash" # note',
      'EQUALS=host=db;port=5432',
      'CRLF=windows\r',
      'DUP=first',
      'DUP=second',
    ].join('\n'),
  );

  assertEquals(parsed, {
    PLAIN: 'value',
    HASH: 'a#b',
    EMPTY: '',
    SPACED: 'padded',
    EXPORTED: 'yes',
    SINGLE: 'keeps \\n and "quotes"',
    DOUBLE: 'line\nbreak "quoted" back\\slash',
    EQUALS: 'host=db;port=5432',
    CRLF: 'windows',
    DUP: 'second',
  });
});

Deno.test('parseDotenv rejects malformed assignments', () => {
  for (const line of [
    'NO_EQUALS',
    '=value',
    '1BAD=value',
    'BAD-KEY=value',
    'OPEN="unterminated',
    "OPEN='unterminated",
    'TRAIL="quoted" junk',
  ]) {
    assertEquals(
      assertThrows(() => parseDotenv(line), Rejection).errors,
      [{ id: 'dotenv_malformed' }],
      line,
    );
  }
});

Deno.test('resolveTaskEnvironment applies service, files, inline, then bindings', () => {
  const resolved = resolveTaskEnvironment({
    service: { A: 'service', B: 'service', C: 'service', D: 'service', KEEP: 'service' },
    files: [
      { A: 'file1', B: 'file1', C: 'file1' },
      { B: 'file2', C: 'file2' },
    ],
    inline: { C: 'inline', D: 'inline' },
    bindings: { D: 'binding' },
  });

  assertEquals(resolved, {
    effective: { A: 'file1', B: 'file2', C: 'inline', D: 'binding', KEEP: 'service' },
    overrides: { A: 'file1', B: 'file2', C: 'inline', D: 'binding' },
  });
});

Deno.test(
  'loadEnvironmentFiles parses files in order and never touches the Ace process',
  async () => {
    const root = await temporaryRoot();
    const first = join(root, 'first.env');
    const second = join(root, 'second.env');
    await Deno.writeTextFile(first, 'ACE_P4_PROBE=a$b\n');
    await Deno.writeTextFile(second, 'OTHER=1\n');

    assertEquals(
      await resultOf(() => loadEnvironmentFiles([first, second])),
      succeed<Record<string, string>[]>([{ ACE_P4_PROBE: 'a$b' }, { OTHER: '1' }]),
    );

    assertEquals(Deno.env.get('ACE_P4_PROBE'), undefined);
    assertEquals(
      await resultOf(() => loadEnvironmentFiles([join(root, 'missing.env')])),
      fail('environment_file_missing'),
    );

    await Deno.writeTextFile(second, 'broken line\n');
    assertEquals(
      await resultOf(() => loadEnvironmentFiles([first, second])),
      fail('dotenv_malformed'),
    );
  },
);

Deno.test('Compose uses one literal -e pair for each environment entry', async () => {
  const { runner, requests } = recordingRunner(() => outcome());
  const compose = createCompose({ runner, signal: new AbortController().signal });
  await ExecComposeService.execute({
    compose,
    invocation: { directory: '/project', environment: {} },
    service: 'web',
    command: ['true'],
    environment: { A: '1', PRICE: '$5', EMPTY: '' },
    timeoutMs: 500,
  });

  assertEquals(requests[0].argv.slice(3, -2), ['-e', 'A=1', '-e', 'PRICE=$5', '-e', 'EMPTY=']);
});
