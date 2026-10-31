// A script's help: the first comment block after the shebang, starting with `# ace: <summary>`.
// Listings, plans, `ace help` and `ace doctor` all read it here, and nothing here runs the script.

export type ScriptHelp = { summary: string; text: string };

export type ScriptHeader = { help: ScriptHelp | null; readable: boolean };

const prefixBytes = 65536;
const hash = 0x23;
const newline = 0x0a;

const decoder = new TextDecoder('utf-8', { fatal: true });

// What a terminal would act on, or take for a new line: the C0 and C1 controls and DEL, but for the
// tab, and the Unicode line and paragraph separators.
export function printable(text: string): string {
  return text.replace(/[^\P{Cc}\t]|[\u2028\u2029]/gu, '');
}

// Null for anything but a regular file: reading a FIFO would wait for a writer.
async function readPrefix(path: string): Promise<{ bytes: Uint8Array; whole: boolean } | null> {
  try {
    if (!(await Deno.stat(path)).isFile) {
      return null;
    }

    const file = await Deno.open(path);

    try {
      const bytes = new Uint8Array(prefixBytes);
      let length = 0;

      while (length < prefixBytes) {
        const read = await file.read(bytes.subarray(length));

        if (read === null) {
          return { bytes: bytes.subarray(0, length), whole: true };
        }

        length += read;
      }

      return { bytes, whole: false };
    } finally {
      file.close();
    }
  } catch {
    return null;
  }
}

function* linesOf(bytes: Uint8Array, whole: boolean): Generator<Uint8Array> {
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
function decodeBlock(lines: Generator<Uint8Array>): string[] | null {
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

function parseBlock(block: string[]): ScriptHelp | null {
  const [, written] = /^# ace: (.*)$/su.exec(block[0] ?? '') ?? [];
  const summary = printable(written ?? '').trim();

  if (!summary) {
    return null;
  }

  const rest = block.slice(1).map((line) => printable(line.replace(/^# ?/, '')));

  return { summary, text: [summary, ...rest].join('\n').trimEnd() };
}

export async function readHeader(path: string): Promise<ScriptHeader> {
  const prefix = await readPrefix(path);

  if (!prefix) {
    return { help: null, readable: false };
  }

  const block = decodeBlock(linesOf(prefix.bytes, prefix.whole));

  return { help: block && parseBlock(block), readable: true };
}
