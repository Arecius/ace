import { join } from '@std/path';
import { z } from 'zod';

// `deploys.jsonl`, the one file Ace keeps: append-only, one `started` line before a script runs
// and one `finished` line after it. It holds no script output and no environment value.

const StartedSchema = z.object({
  id: z.string(),
  event: z.literal('started'),
  environment: z.string(),
  ref: z.string(),
  commit: z.string(),
  version: z.string(),
  startedAt: z.string(),
});

const FinishedSchema = StartedSchema.extend({
  event: z.literal('finished'),
  finishedAt: z.string(),
  result: z.enum(['succeeded', 'failed', 'timed_out', 'cancelled']),
  exitCode: z.number().nullable(),
});

const LineSchema = z.discriminatedUnion('event', [StartedSchema, FinishedSchema]);

export type StartedLine = z.infer<typeof StartedSchema>;

type FinishedLine = z.infer<typeof FinishedSchema>;

export type DeployResult = FinishedLine['result'];

// A deploy as `ace deploys` shows it; `unknown` is a started line with no final line.
export type DeployEntry = Omit<StartedLine, 'event'> & {
  finishedAt: string | null;
  result: DeployResult | 'unknown';
  exitCode: number | null;
};

export const recordFile = (directory: string) => join(directory, 'deploys.jsonl');

const newline = 10;

// Whether a crash cut the last line short, which the next line must not continue.
async function endsMidLine(file: string): Promise<boolean> {
  let record: Deno.FsFile;

  try {
    record = await Deno.open(file);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }

  try {
    if ((await record.stat()).size === 0) {
      return false;
    }

    const last = new Uint8Array(1);

    await record.seek(-1, Deno.SeekMode.End);
    await record.read(last);

    return last[0] !== newline;
  } finally {
    record.close();
  }
}

export async function appendLine(
  directory: string,
  line: StartedLine | FinishedLine,
): Promise<void> {
  const file = recordFile(directory);

  await Deno.mkdir(directory, { recursive: true });

  const start = (await endsMidLine(file)) ? '\n' : '';

  await Deno.writeTextFile(file, `${start}${JSON.stringify(line)}\n`, { append: true });
}

function parseLine(text: string): StartedLine | FinishedLine | null {
  try {
    const parsed = LineSchema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Newest first. A line cut short by a crash cannot be read, so it is left out.
export async function readEntries(directory: string): Promise<DeployEntry[]> {
  let text: string;

  try {
    text = await Deno.readTextFile(recordFile(directory));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return [];
    }

    throw error;
  }

  const entries = new Map<string, DeployEntry>();

  for (const raw of text.split('\n')) {
    const line = raw ? parseLine(raw) : null;

    if (line) {
      const entry = { finishedAt: null, result: 'unknown' as const, exitCode: null, ...line };

      entries.set(line.id, {
        id: entry.id,
        environment: entry.environment,
        ref: entry.ref,
        commit: entry.commit,
        version: entry.version,
        startedAt: entry.startedAt,
        finishedAt: entry.finishedAt,
        result: entry.result,
        exitCode: entry.exitCode,
      });
    }
  }

  return [...entries.values()].reverse();
}
