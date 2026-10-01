import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { parseDotenv } from '@/environment/dotenv.ts';
import { loadEnvironmentFiles, resolveTaskEnvironment } from '@/environment/precedence.ts';
import { writeOverride, withOverride } from '@/environment/override.ts';
import { redact } from '@/environment/redaction.ts';
import { createState } from '@/infrastructure/state.ts';

const testRoot = '/private/tmp/ace-tests';

async function temporaryRoot(): Promise<string> {
  await Deno.mkdir(testRoot, { recursive: true });

  return Deno.makeTempDir({ dir: testRoot, prefix: 'p4-environment-' });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

async function journalSteps(root: string, operationId: string): Promise<string[]> {
  const records = await createState(join(root, 'state')).replay(operationId);

  if (!records.success) {
    throw new Error(records.errors.join(','));
  }

  return records.data.map((record) => `${record.step}:${record.outcome}`);
}

Deno.test('parseDotenv keeps dollar signs and command substitution literal', () => {
  const parsed = parseDotenv(
    ['A=a$b', `B=\${HOME}`, 'C="x$(whoami)y"', "D='$USER'", 'E=`id`'].join('\n'),
  );

  assertEquals(
    parsed,
    succeed({ A: 'a$b', B: `\${HOME}`, C: 'x$(whoami)y', D: '$USER', E: '`id`' }),
  );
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

  assertEquals(
    parsed,
    succeed({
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
    }),
  );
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
    assertEquals(parseDotenv(line), fail('dotenv_malformed'), line);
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
      await loadEnvironmentFiles([first, second]),
      succeed<Record<string, string>[]>([{ ACE_P4_PROBE: 'a$b' }, { OTHER: '1' }]),
    );

    assertEquals(Deno.env.get('ACE_P4_PROBE'), undefined);
    assertEquals(
      await loadEnvironmentFiles([join(root, 'missing.env')]),
      fail('environment_file_missing'),
    );

    await Deno.writeTextFile(second, 'broken line\n');
    assertEquals(await loadEnvironmentFiles([first, second]), fail('dotenv_malformed'));
  },
);

Deno.test(
  'writeOverride journals the path first, writes 0600 and escapes literal dollars',
  async () => {
    const root = await temporaryRoot();
    const state = createState(join(root, 'state'));
    const operationId = crypto.randomUUID();

    const written = await writeOverride({
      state,
      operationId,
      service: 'worker',
      environment: { TOKEN: 'a$b', REF: `\${HOME}`, PLAIN: 'value' },
    });

    if (!written.success) {
      throw new Error(written.errors.join(','));
    }

    const { path } = written.data;
    const content = await Deno.readTextFile(path);

    assertEquals(path.startsWith(join(root, 'state', 'overrides')), true);
    assertEquals((await Deno.stat(path)).mode! % 0o1000, 0o600);
    assertEquals((await Deno.stat(join(root, 'state', 'overrides'))).mode! % 0o1000, 0o700);
    assertEquals(content.includes('"a$$b"'), true);
    assertEquals(content.includes(`"$\${HOME}"`), true);
    assertEquals(JSON.parse(content), {
      services: { worker: { environment: { TOKEN: 'a$$b', REF: `$\${HOME}`, PLAIN: 'value' } } },
    });

    const records = await state.replay(operationId);

    if (!records.success) {
      throw new Error(records.errors.join(','));
    }

    assertEquals(
      records.data.map((record) => [record.step, record.target, record.outcome]),
      [
        ['environment_override', path, 'planned'],
        ['environment_override', path, 'written'],
      ],
    );

    assertEquals(JSON.stringify(records.data).includes('a$b'), false);

    assertEquals(await written.data.cleanup(), succeed(null));
    assertEquals(await written.data.cleanup(), succeed(null));
    assertEquals(await exists(path), false);
    assertEquals(await journalSteps(root, operationId), [
      'environment_override:planned',
      'environment_override:written',
      'environment_override:removed',
    ]);
  },
);

Deno.test('writeOverride does not write when the journal intent cannot be recorded', async () => {
  const root = await temporaryRoot();
  const state = createState(join(root, 'state'));

  const written = await writeOverride({
    state,
    operationId: 'not a valid id',
    service: 'worker',
    environment: { TOKEN: 'secret' },
  });

  assertEquals(written, fail('state_invalid'));
  assertEquals(await exists(join(root, 'state', 'overrides')), false);
});

Deno.test('writeOverride rejects keys and services Compose could reinterpret', async () => {
  const root = await temporaryRoot();
  const state = createState(join(root, 'state'));

  for (const [service, environment] of [
    ['worker', { BAD$KEY: 'x' }],
    ['', { OK: 'x' }],
  ] as const) {
    assertEquals(
      await writeOverride({ state, operationId: crypto.randomUUID(), service, environment }),
      fail('environment_invalid'),
    );
  }

  assertEquals(await exists(join(root, 'state', 'overrides')), false);
});

async function runThrough(
  outcome: 'success' | 'failure' | 'throw' | 'timeout' | 'cancel',
): Promise<void> {
  const root = await temporaryRoot();
  const state = createState(join(root, 'state'));
  const operationId = crypto.randomUUID();
  const controller = new AbortController();
  let seen = '';

  const run = withOverride(
    { state, operationId, service: 'worker', environment: { SECRET: 'a$b' } },
    async (path) => {
      seen = path;
      assertEquals((await Deno.readTextFile(path)).includes('"a$$b"'), true);
      assertEquals((await Deno.stat(path)).mode! % 0o1000, 0o600);

      if (outcome === 'success') {
        return succeed('done');
      }

      if (outcome === 'failure') {
        return fail('task_failed');
      }

      if (outcome === 'throw') {
        throw new Error('boom');
      }

      const signal = outcome === 'timeout' ? AbortSignal.timeout(5) : controller.signal;

      if (outcome === 'cancel') {
        setTimeout(() => controller.abort(), 5);
      }

      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });

      return succeed('unreachable');
    },
  );

  if (outcome === 'success') {
    assertEquals(await run, succeed('done'));
  } else if (outcome === 'failure') {
    assertEquals(await run, fail('task_failed'));
  } else if (outcome === 'throw') {
    await assertRejects(() => run, Error, 'boom');
  } else {
    const error = await run.then(
      () => null,
      (reason: unknown) => reason,
    );

    assertEquals(error instanceof DOMException, true, outcome);
    assertEquals(
      (error as DOMException).name,
      outcome === 'timeout' ? 'TimeoutError' : 'AbortError',
    );
  }

  assertEquals(seen === '', false);
  assertEquals(await exists(seen), false, `${outcome}: override left behind`);
  assertEquals(await journalSteps(root, operationId), [
    'environment_override:planned',
    'environment_override:written',
    'environment_override:removed',
  ]);
}

for (const outcome of ['success', 'failure', 'throw', 'timeout', 'cancel'] as const) {
  Deno.test(`withOverride removes the override on the ${outcome} path`, () => runThrough(outcome));
}

Deno.test('withOverride reports a cleanup failure instead of hiding it', async () => {
  const root = await temporaryRoot();
  const state = createState(join(root, 'state'));
  const operationId = crypto.randomUUID();

  const result = await withOverride(
    { state, operationId, service: 'worker', environment: { A: 'b' } },
    async (path) => {
      await Deno.remove(path);
      await Deno.mkdir(path);
      await Deno.writeTextFile(join(path, 'blocker'), 'x');

      return succeed('done');
    },
  );

  assertEquals(result, fail('override_cleanup_failed'));
  assertEquals(await journalSteps(root, operationId), [
    'environment_override:planned',
    'environment_override:written',
    'environment_override:failed',
  ]);
});

Deno.test('redact removes every known secret value from strings and records', () => {
  const secrets = ['supersecret', 'a$b', '', 'super'];

  assertEquals(
    redact('password=supersecret token=a$b note=superb', secrets),
    'password=[REDACTED] token=[REDACTED] note=[REDACTED]b',
  );

  assertEquals(
    redact(
      { errors: ['x'], nested: { value: 'hide supersecret', count: 2 }, list: ['a$b'] },
      secrets,
    ),
    { errors: ['x'], nested: { value: 'hide [REDACTED]', count: 2 }, list: ['[REDACTED]'] },
  );

  assertEquals(redact('nothing to hide', secrets), 'nothing to hide');
  assertEquals(redact('', secrets), '');
});
