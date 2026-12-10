import type { OutputSink, OutputSource } from '@/infrastructure/process/output.ts';
import type { Style } from '@/cli/style.ts';

// How the output of the programs Ace starts reaches the terminal.
//
// - --json: everything on stderr, untouched; stdout carries the envelope alone.
// - --raw: stdout to stdout, stderr to stderr, untouched.
// - otherwise: the same routing, line by line, with Compose's progress lines tidied and, for
//   `ace logs` and `ace start`, each log line pretty-printed (JSON lines become
//   `time level message key=value`).

type PresenterOptions = {
  json: boolean;
  raw: boolean;
  // Pretty-print `service | line` log lines on stdout (`ace logs`, `ace start`).
  logs: boolean;
  // Each stream is coloured only when it goes to a terminal.
  styles: Record<OutputSource, Style>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  now?: () => Date;
};

// Compose names Ace's objects `ace-<project>-<workspace>-<8 hex>`; the rest is what people know.
const aceName = /^ace-[a-z0-9-]+?-[0-9a-f]{8}[-_]/;

const doneVerbs = new Set([
  'created',
  'started',
  'stopped',
  'removed',
  'pulled',
  'healthy',
  'running',
  'recreated',
  'exited',
  'built',
  'killed',
]);

const failedVerbs = new Set(['error', 'unhealthy']);

const progressLine = /^\s*(Container|Network|Volume|Image)\s+"?([^"\s]+)"?\s+(\w+)\s*$/;
// The prefix of a shard's lines (`[2/6] `, `[2/6 setup] `), kept in front of the tidied line.
const shardPrefix = /^(\[\d+\/\d+(?: [a-z]+)?\] )(.*)$/s;
const pullLine = /^\s*(\S+)\s+(Pulling|Pulled)\s*$/;

function shortName(kind: string, name: string): string {
  const local = name.replace(aceName, '');

  if (kind !== 'Container') {
    return `${kind.toLowerCase()} ${local}`;
  }

  // `web-run-083c06957aa6` is the throwaway container of a task; `web-1` the first replica.
  const task = /^(.+)-run-[0-9a-f]{12}$/.exec(local);

  if (task) {
    return `${task[1]} (task)`;
  }

  return local.replace(/-1$/, '');
}

// ` Container ace-hello-default-6f4b3eaf-web-1 Started` → `  ✓ web  started`.
export function formatProgress(line: string, style: Style): string | null {
  const progress = progressLine.exec(line);
  const pull = progress ? null : pullLine.exec(line);

  if (!progress && !pull) {
    return null;
  }

  const name = progress ? shortName(progress[1], progress[2]) : pull![1];
  const verb = (progress ? progress[3] : pull![2]).toLowerCase();

  if (failedVerbs.has(verb)) {
    return `  ${style.bad('✗')} ${name}  ${style.bad(verb)}`;
  }

  if (doneVerbs.has(verb)) {
    return `  ${style.good('✓')} ${name}  ${style.dim(verb)}`;
  }

  return style.dim(`  … ${name}  ${verb}`);
}

const timeKeys = ['time', 'timestamp', 'ts', '@timestamp', 'at', 'datetime'];
const levelKeys = ['level', 'severity', 'lvl', 'levelname'];
const messageKeys = ['message', 'msg'];

// pino and bunyan write numeric levels.
const numericLevels: Record<number, string> = {
  10: 'trace',
  20: 'debug',
  30: 'info',
  40: 'warn',
  50: 'error',
  60: 'fatal',
};

function levelText(value: unknown): string {
  return typeof value === 'number' ? (numericLevels[value] ?? String(value)) : String(value);
}

function levelStyle(level: string, style: Style): (text: string) => string {
  if (/^(err|fatal|crit|alert|emerg|panic)/i.test(level)) {
    return style.bad;
  }

  if (/^warn/i.test(level)) {
    return style.pending;
  }

  if (/^(debug|trace|verbose)/i.test(level)) {
    return style.dim;
  }

  return (text) => text;
}

function pick(record: Record<string, unknown>, keys: string[]): [string, unknown] | null {
  const key = keys.find((candidate) => record[candidate] !== undefined && record[candidate] !== '');

  return key ? [key, record[key]] : null;
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

function formatTime(value: unknown, now: Date): string | null {
  const date =
    typeof value === 'number'
      ? new Date(value > 1e12 ? value : value * 1000)
      : new Date(String(value));

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  return day === today ? time : `${day} ${time}`;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value);
  }

  return JSON.stringify(value);
}

function formatRecord(record: Record<string, unknown>, style: Style, now: Date): string {
  const time = pick(record, timeKeys);
  const level = pick(record, levelKeys);
  const message = pick(record, messageKeys);
  const used = new Set([time?.[0], level?.[0], message?.[0]]);

  const levelName = level ? levelText(level[1]) : null;

  const shownTime = time ? formatTime(time[1], now) : null;

  if (time && shownTime === null) {
    used.delete(time[0]);
  }

  const fields = Object.entries(record)
    .filter(([key, value]) => !used.has(key) && value !== null && value !== undefined)
    .map(([key, value]) => `${style.dim(`${key}=`)}${formatValue(value)}`);

  const levelColumn = levelName
    ? levelStyle(levelName, style)(levelName.toUpperCase().padEnd(5))
    : null;

  const parts = [
    shownTime ? style.dim(shownTime) : null,
    levelColumn,
    message ? String(message[1]) : null,
    fields.length ? fields.join(' ') : null,
  ].filter((part) => part !== null);

  return parts.join('  ');
}

// Level words in plain log lines: `ERROR:` from Postgres, `[warn]` from nginx.
function highlightLevels(text: string, style: Style): string {
  if (!style.enabled) {
    return text;
  }

  return text
    .replace(/\b(ERROR|FATAL|PANIC|CRITICAL)\b|\[(error|crit|alert|emerg)\]/g, (word) =>
      style.bad(word),
    )
    .replace(/\b(WARN|WARNING)\b|\[warn\]/g, (word) => style.pending(word));
}

// `app-1  | {"level":"info",...}` → `app-1  │ 05:22:57  INFO   Ingest completed  path=…`.
export function formatLogLine(line: string, style: Style, now = new Date()): string {
  const prefixed = /^(\S+?)(\s*)\|(?: (.*))?$/.exec(line);
  const [service, gap, content] = prefixed ? [prefixed[1], prefixed[2], prefixed[3] ?? ''] : [];
  const body = prefixed ? content! : line;

  let formatted = highlightLevels(body, style);

  if (body.startsWith('{')) {
    try {
      const record = JSON.parse(body);

      if (record && typeof record === 'object' && !Array.isArray(record)) {
        formatted = formatRecord(record, style, now);
      }
    } catch {
      /* Not JSON after all: shown as written. */
    }
  }

  return prefixed ? `${style.service(service!)}${gap}${style.dim('│')} ${formatted}` : formatted;
}

// A partial line could still turn into a Compose progress line; anything else is written as it
// arrives so prompts and progress dots are not held back.
const mayBeProgress =
  /^\s*(?:(?:Container|Network|Volume|Image)(?:\s.*)?|[A-Za-z]*|\S+\s+P?[a-z]*)$/;

// What Ace keeps of a stream between two chunks of bytes.
type StreamState = { decoder: TextDecoder; pending: string; passing: boolean };

type Streams = Record<OutputSource, StreamState>;

function currentTime(): Date {
  return new Date();
}

// --json sends everything to stderr; --raw keeps each stream where it was.
function destination(options: PresenterOptions, source: OutputSource): (text: string) => void {
  return options.json || source === 'stderr' ? options.stderr : options.stdout;
}

function createRelay(options: PresenterOptions): OutputSink {
  const decoders: Record<OutputSource, TextDecoder> = {
    stdout: new TextDecoder(),
    stderr: new TextDecoder(),
  };

  return {
    write: (bytes, source) =>
      Promise.resolve(
        destination(options, source)(decoders[source].decode(bytes, { stream: true })),
      ),
    close: (source) => Promise.resolve(destination(options, source)(decoders[source].decode())),
  };
}

function formatLine(options: PresenterOptions, line: string, source: OutputSource): string {
  const { logs, styles, now = currentTime } = options;

  if (source === 'stdout') {
    return logs ? formatLogLine(line, styles.stdout, now()) : line;
  }

  const [, prefix = '', rest = line] = shardPrefix.exec(line) ?? [];
  const progress = formatProgress(rest, styles.stderr);

  return progress === null ? line : `${prefix}${progress}`;
}

// stdout of a task or exec is the program's own output: passed through as bytes.
function lineBased(options: PresenterOptions, source: OutputSource): boolean {
  return source === 'stderr' || options.logs;
}

function emit(options: PresenterOptions, source: OutputSource, text: string): void {
  if (text) {
    (source === 'stdout' ? options.stdout : options.stderr)(text);
  }
}

function writeTidied(
  options: PresenterOptions,
  streams: Streams,
  bytes: Uint8Array,
  source: OutputSource,
): Promise<void> {
  const current = streams[source];

  if (!lineBased(options, source)) {
    emit(options, source, current.decoder.decode(bytes, { stream: true }));

    return Promise.resolve();
  }

  const lines = (current.pending + current.decoder.decode(bytes, { stream: true })).split('\n');

  current.pending = lines.pop()!;

  let text = '';

  for (const line of lines) {
    text += current.passing ? `${line}\n` : `${formatLine(options, line, source)}\n`;
    current.passing = false;
  }

  if (
    current.pending &&
    (current.passing || (!options.logs && !mayBeProgress.test(current.pending)))
  ) {
    text += current.pending;
    current.pending = '';
    current.passing = true;
  }

  emit(options, source, text);

  return Promise.resolve();
}

function closeTidied(
  options: PresenterOptions,
  streams: Streams,
  source: OutputSource,
): Promise<void> {
  const current = streams[source];
  const rest = current.pending + current.decoder.decode();

  current.pending = '';

  if (rest) {
    const written =
      current.passing || !lineBased(options, source) ? rest : formatLine(options, rest, source);

    emit(options, source, written);
  }

  current.passing = false;

  return Promise.resolve();
}

function createTidying(options: PresenterOptions): OutputSink {
  const streams: Streams = {
    stdout: { decoder: new TextDecoder(), pending: '', passing: false },
    stderr: { decoder: new TextDecoder(), pending: '', passing: false },
  };

  return {
    write: (bytes, source) => writeTidied(options, streams, bytes, source),
    close: (source) => closeTidied(options, streams, source),
  };
}

export function createPresenter(options: PresenterOptions): OutputSink {
  return options.json || options.raw ? createRelay(options) : createTidying(options);
}
