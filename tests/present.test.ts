import { assertEquals } from '@std/assert';
import { createPresenter, formatLogLine, formatProgress } from '@/cli/present.ts';
import { colorWanted, createStyle, plainStyle, visibleLength } from '@/cli/style.ts';
import { renderEnvelope } from '@/cli/output.ts';
import { failWithDetails, succeed } from '@/core/operation.ts';
import type { OutputSink } from '@/infrastructure/process/output.ts';

const color = createStyle(true);
const encode = (text: string) => new TextEncoder().encode(text);
const noon = () => new Date(2026, 9, 25, 12, 0, 0);

function capture(options: { json?: boolean; raw?: boolean; logs?: boolean }) {
  const written = { stdout: '', stderr: '' };

  const sink: OutputSink = createPresenter({
    json: options.json ?? false,
    raw: options.raw ?? false,
    logs: options.logs ?? false,
    styles: { stdout: plainStyle, stderr: plainStyle },
    stdout: (text) => {
      written.stdout += text;
    },
    stderr: (text) => {
      written.stderr += text;
    },
    now: noon,
  });

  return { sink, written };
}

// ── Compose progress ───────────────────────────────────────────────────────

Deno.test('a Compose progress line names the service without the Ace prefix', () => {
  assertEquals(
    formatProgress(' Container ace-hello-default-6f4b3eaf-web-1 Started ', plainStyle),
    '  ✓ web  started',
  );

  assertEquals(
    formatProgress(
      ' Container ace-hello-default-6f4b3eaf-web-run-083c06957aa6 Creating ',
      plainStyle,
    ),
    '  … web (task)  creating',
  );

  assertEquals(
    formatProgress(' Network ace-hello-default-6f4b3eaf_default Created', plainStyle),
    '  ✓ network default  created',
  );

  assertEquals(formatProgress(' web Pulling ', plainStyle), '  … web  pulling');
  assertEquals(formatProgress('hello from the stack', plainStyle), null);
});

Deno.test('a failed Compose step is red, a finished one green, one in progress dim', () => {
  assertEquals(
    formatProgress(' Container ace-a-default-6f4b3eaf-db-1 Error', color),
    `  ${color.bad('✗')} db  ${color.bad('error')}`,
  );

  assertEquals(
    formatProgress(' Container ace-a-default-6f4b3eaf-db-1 Healthy', color),
    `  ${color.good('✓')} db  ${color.dim('healthy')}`,
  );

  assertEquals(
    formatProgress(' Container ace-a-default-6f4b3eaf-db-1 Waiting', color),
    color.dim('  … db  waiting'),
  );
});

// ── log lines ──────────────────────────────────────────────────────────────

Deno.test('a JSON log line becomes time, level, message and the other fields', () => {
  const at = new Date(2026, 9, 25, 5, 22, 57).toISOString();
  const line = `app-1  | {"level":"info","message":"Ingest completed","provider":"codex","lines":27,"path":"/a b","at":"${at}"}`;

  assertEquals(
    formatLogLine(line, plainStyle, noon()),
    'app-1  │ 05:22:57  INFO   Ingest completed  provider=codex lines=27 path="/a b"',
  );
});

Deno.test('a log line from another day shows its date; numeric levels get their names', () => {
  const formatted = formatLogLine(
    'api-1 | {"level":50,"msg":"boom","time":1700000000000}',
    plainStyle,
    noon(),
  );

  assertEquals(formatted.startsWith('api-1 │ 2023-11-'), true, formatted);
  assertEquals(formatted.endsWith('  ERROR  boom'), true, formatted);
});

Deno.test('plain log lines stay as written, with level words coloured only', () => {
  const line = 'db-1  | 2026-10-25 05:20:16.305 UTC [521] ERROR:  relation "users" does not exist';

  assertEquals(
    formatLogLine(line, plainStyle, noon()),
    'db-1  │ 2026-10-25 05:20:16.305 UTC [521] ERROR:  relation "users" does not exist',
  );

  assertEquals(
    formatLogLine('web-1  | 2026/10/25 [warn] 1#1: slow', color, noon()).includes(
      color.pending('[warn]'),
    ),
    true,
  );

  assertEquals(formatLogLine('not a log line {', plainStyle, noon()), 'not a log line {');
});

// ── routing ────────────────────────────────────────────────────────────────

Deno.test(
  'without --json the program stdout goes to stdout, so `ace logs` can be piped',
  async () => {
    const { sink, written } = capture({ logs: true });

    await sink.write(encode('web-1  | {"msg":"a"}\nweb-1  | pla'), 'stdout');
    await sink.write(encode('in\n'), 'stdout');
    await sink.close?.('stdout');

    assertEquals(written, { stdout: 'web-1  │ a\nweb-1  │ plain\n', stderr: '' });
  },
);

Deno.test('with --json the program output goes to stderr untouched', async () => {
  const { sink, written } = capture({ json: true, logs: true });

  await sink.write(encode('web-1  | {"msg":"a"}\n'), 'stdout');
  await sink.write(encode(' Container x Created\n'), 'stderr');

  assertEquals(written, { stdout: '', stderr: 'web-1  | {"msg":"a"}\n Container x Created\n' });
});

Deno.test('with --raw nothing is reformatted but stdout stays on stdout', async () => {
  const { sink, written } = capture({ raw: true, logs: true });

  await sink.write(encode('web-1  | {"msg":"a"}\n'), 'stdout');
  await sink.write(encode(' Container ace-a-default-6f4b3eaf-web-1 Created\n'), 'stderr');

  assertEquals(written, {
    stdout: 'web-1  | {"msg":"a"}\n',
    stderr: ' Container ace-a-default-6f4b3eaf-web-1 Created\n',
  });
});

Deno.test(
  'a task stdout passes as it arrives; its stderr keeps unfinished text moving',
  async () => {
    const { sink, written } = capture({});

    await sink.write(encode('progress: 10%'), 'stdout');
    assertEquals(written.stdout, 'progress: 10%');

    await sink.write(
      encode(' Container ace-a-default-6f4b3eaf-web-run-083c06957aa6 Crea'),
      'stderr',
    );

    assertEquals(written.stderr, '');

    await sink.write(encode('ted\nloading...'), 'stderr');
    assertEquals(written.stderr, '  ✓ web (task)  created\nloading...');

    await sink.write(encode(' done\n'), 'stderr');
    await sink.close?.('stderr');
    assertEquals(written.stderr, '  ✓ web (task)  created\nloading... done\n');
  },
);

// ── colour ─────────────────────────────────────────────────────────────────

Deno.test('colour is used on a terminal only, and never with NO_COLOR', () => {
  assertEquals(
    colorWanted(true, () => undefined),
    true,
  );

  assertEquals(
    colorWanted(false, () => undefined),
    false,
  );

  assertEquals(
    colorWanted(true, (key) => (key === 'NO_COLOR' ? '1' : undefined)),
    false,
  );
});

Deno.test('coloured status keeps its columns and paints each state by what it means', () => {
  const output = renderEnvelope(
    {
      schemaVersion: 2,
      invocationId: 'x',
      projectId: 'shop',
      workspace: 'default',
      operation: 'Stacks.Status',
      result: succeed({
        services: [
          { service: 'web', containerId: 'a', state: 'healthy', exitCode: 0 },
          { service: 'worker', containerId: 'b', state: 'exited', exitCode: 1 },
          { service: 'db', containerId: 'c', state: 'starting', exitCode: 0 },
        ],
      }),
      report: {},
    },
    false,
    color,
  );

  const lines = output.trimEnd().split('\n');

  assertEquals(lines[0], color.bold('shop · default'));
  assertEquals(lines[1], `  web     ${color.good('healthy')}`);
  assertEquals(lines[2], `  worker  ${color.bad('exited (code 1)')}`);
  assertEquals(lines[3], `  db      ${color.pending('starting')}`);
  assertEquals(visibleLength(lines[2]), '  worker  exited (code 1)'.length);
});

Deno.test('a coloured error shows its identifier in red and the tool output dimmed', () => {
  const output = renderEnvelope(
    {
      schemaVersion: 2,
      invocationId: 'x',
      projectId: null,
      workspace: null,
      operation: 'Workspaces.Up',
      result: failWithDetails(
        'compose_failed',
        { stderr: 'port taken\n', exitCode: 1 },
        'docker compose',
      ),
      report: {},
    },
    false,
    color,
  );

  assertEquals(output.startsWith(color.bad(color.bold('compose_failed'))), true, output);
  assertEquals(
    output.endsWith(`  docker compose exited with code 1:\n    ${color.dim('port taken')}\n`),
    true,
  );
});
