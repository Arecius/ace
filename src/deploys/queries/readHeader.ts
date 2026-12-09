import { decodeBlock, linesOf, parseBlock, type ScriptHeader } from '@/deploys/lib/header.ts';

const prefixBytes = 65536;

export async function readHeader(path: string): Promise<ScriptHeader> {
  const prefix = await readPrefix(path);

  if (!prefix) {
    return { help: null, readable: false };
  }

  const block = decodeBlock(linesOf(prefix.bytes, prefix.whole));

  return { help: block && parseBlock(block), readable: true };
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
