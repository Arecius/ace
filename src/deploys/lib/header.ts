// A script's help: the first comment block after the shebang, starting with `# ace: <summary>`.
// Listings, plans, `ace help` and `ace doctor` read it through `readHeader`; nothing runs the script.

import { printable } from '@/core/text.ts';

export type ScriptHelp = { summary: string; text: string };

export type ScriptHeader = { help: ScriptHelp | null; readable: boolean };

const hash = 0x23;
const newline = 0x0a;

const decoder = new TextDecoder('utf-8', { fatal: true });

export function* linesOf(bytes: Uint8Array, whole: boolean): Generator<Uint8Array> {
  let start = 0;

  while (start < bytes.length) {
    const end = bytes.indexOf(newline, start);

    if (end === -1) {
      // The last line of a prefix may be cut anywhere.
      if (whole) {
        yield bytes.subarray(start);
      }

      return;
    }

    yield bytes.subarray(start, end);
    start = end + 1;
  }
}

// Only the block is decoded, so what follows it may be anything. Null for a line in the block that
// is no text.
export function decodeBlock(lines: Generator<Uint8Array>): string[] | null {
  const block: string[] = [];
  let first = true;

  for (const line of lines) {
    const shebang = first && line[0] === hash && line[1] === 0x21;

    first = false;

    if (!shebang) {
      if (line[0] !== hash) {
        return block;
      }

      try {
        const text = decoder.decode(line).replace(/\r$/, '');

        if (text.includes('\0')) {
          return null;
        }

        block.push(text);
      } catch {
        return null;
      }
    }
  }

  return block;
}

export function parseBlock(block: string[]): ScriptHelp | null {
  const [, written] = /^# ace: (.*)$/su.exec(block[0] ?? '') ?? [];
  const summary = printable(written ?? '').trim();

  if (!summary) {
    return null;
  }

  const rest = block.slice(1).map((line) => printable(line.replace(/^# ?/, '')));

  return { summary, text: [summary, ...rest].join('\n').trimEnd() };
}
