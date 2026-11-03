// Decodes an HTTP/1.1 chunked body as its bytes arrive. Each call takes the next bytes of the body
// and returns the data they complete, or null once the framing is malformed. After the last chunk
// (size 0) the trailer and anything after it are ignored.
export function createChunkedDecoder(): (bytes: Uint8Array) => Uint8Array | null {
  let buffer: Uint8Array = new Uint8Array(0);
  let remaining = 0;
  let state: 'size' | 'data' | 'end-of-data' | 'done' | 'broken' = 'size';

  return (bytes) => {
    if (state === 'broken') {
      return null;
    }

    buffer = concat(buffer, bytes);
    const out: Uint8Array[] = [];

    while (state !== 'done') {
      if (state === 'size') {
        const end = indexOfCrlf(buffer);

        if (end < 0) {
          if (buffer.length > 1024) {
            state = 'broken';

            return null;
          }

          break;
        }

        const line = new TextDecoder().decode(buffer.subarray(0, end)).split(';')[0].trim();

        if (!/^[0-9a-fA-F]{1,8}$/.test(line)) {
          state = 'broken';

          return null;
        }

        buffer = buffer.subarray(end + 2);
        remaining = parseInt(line, 16);
        state = remaining === 0 ? 'done' : 'data';
      } else if (state === 'data') {
        if (!buffer.length) {
          break;
        }

        const take = Math.min(remaining, buffer.length);
        out.push(buffer.subarray(0, take));
        buffer = buffer.subarray(take);
        remaining -= take;

        if (remaining === 0) {
          state = 'end-of-data';
        }
      } else {
        if (buffer.length < 2) {
          break;
        }

        if (buffer[0] !== 13 || buffer[1] !== 10) {
          state = 'broken';

          return null;
        }

        buffer = buffer.subarray(2);
        state = 'size';
      }
    }

    if (state === 'done') {
      buffer = new Uint8Array(0);
    }

    return out.reduce(concat, new Uint8Array(0));
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);

  return joined;
}

function indexOfCrlf(bytes: Uint8Array): number {
  for (let index = 0; index + 1 < bytes.length; index += 1) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) {
      return index;
    }
  }

  return -1;
}
