export type OutputSource = 'stdout' | 'stderr';

// Where the output of a `stream` request goes; `close` follows the last chunk of a source.
export type OutputSink = {
  write(bytes: Uint8Array, source: OutputSource): Promise<unknown>;
  close?(source: OutputSource): Promise<unknown>;
};

// A sink that writes each whole line with the prefix before it. A partial line waits for its end,
// so lines of children that run at once never mix; the last one is ended when its source closes.
// Blank lines wait for the next line with text: those a step ends with are dropped, since a line
// that is only a prefix says nothing.
export function prefixLines(sink: OutputSink, prefix: string): OutputSink {
  const encoder = new TextEncoder();

  const state: Record<OutputSource, { decoder: TextDecoder; pending: string; blank: string[] }> = {
    stdout: { decoder: new TextDecoder(), pending: '', blank: [] },
    stderr: { decoder: new TextDecoder(), pending: '', blank: [] },
  };

  const writeLine = async (source: OutputSource, line: string) => {
    const current = state[source];

    if (!line.trim()) {
      current.blank.push(line);

      return;
    }

    for (const held of current.blank.splice(0)) {
      await sink.write(encoder.encode(`${prefix}${held}\n`), source);
    }

    await sink.write(encoder.encode(`${prefix}${line}\n`), source);
  };

  return {
    async write(bytes, source) {
      const current = state[source];
      const lines = (current.pending + current.decoder.decode(bytes, { stream: true })).split('\n');

      current.pending = lines.pop()!;

      for (const line of lines) {
        await writeLine(source, line);
      }
    },

    async close(source) {
      const current = state[source];
      const rest = current.pending + current.decoder.decode();

      current.pending = '';

      if (rest) {
        await writeLine(source, rest);
      }

      current.blank = [];
      await sink.close?.(source);
    },
  };
}

export async function* chunks(reader: ReadableStreamDefaultReader<Uint8Array>) {
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    yield next.value;
  }
}
