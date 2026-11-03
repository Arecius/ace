import { assertEquals } from '@std/assert';
import { createChunkedDecoder } from '@/infrastructure/http-chunks.ts';

const encode = (text: string) => new TextEncoder().encode(text);

const decode = (bytes: Uint8Array | null) =>
  bytes === null ? null : new TextDecoder().decode(bytes);

Deno.test('[http-chunks] decodes chunks split at every byte, with extensions and a trailer', () => {
  const body = '5;name=value\r\nhello\r\n7\r\n, world\r\n0\r\nTrailer: x\r\n\r\nignored';
  const decoder = createChunkedDecoder();
  let text = '';

  for (const byte of encode(body)) {
    text += decode(decoder(new Uint8Array([byte])));
  }

  assertEquals(text, 'hello, world');
  // After the last chunk, more bytes add nothing.
  assertEquals(decode(decoder(encode('a\r\nmore bytes\r\n'))), '');
});

Deno.test('[http-chunks] counts a chunk in bytes, not characters', () => {
  const decoder = createChunkedDecoder();

  // "añ" is 3 bytes in UTF-8.
  assertEquals(decode(decoder(encode('3\r\nañ\r\n2\r\n!\n\r\n'))), 'añ!\n');
});

Deno.test('[http-chunks] refuses malformed framing and stays refused', () => {
  const badSize = createChunkedDecoder();

  assertEquals(badSize(encode('zz\r\nhello\r\n')), null);
  assertEquals(badSize(encode('5\r\nhello\r\n')), null);

  const missingCrlf = createChunkedDecoder();

  assertEquals(decode(missingCrlf(encode('5\r\nhello'))), 'hello');
  assertEquals(missingCrlf(encode('XX5\r\nworld\r\n')), null);

  const endlessSize = createChunkedDecoder();

  assertEquals(endlessSize(encode('1'.repeat(1025))), null);
});
