import { assertEquals } from '@std/assert';
import { changedServices, parseHashes } from '@/workspaces/lib/configHashes.ts';

const container = (service: string, hash?: string) => ({
  Config: {
    Labels: {
      'com.docker.compose.service': service,
      ...(hash ? { 'com.docker.compose.config-hash': hash } : {}),
    },
  },
});

Deno.test('parseHashes reads one service and hash a line, and nothing else', () => {
  assertEquals(
    parseHashes('web aaa\ndb bbb\n'),
    new Map([
      ['web', 'aaa'],
      ['db', 'bbb'],
    ]),
  );

  assertEquals(parseHashes('{"services":{}}'), null);
  assertEquals(parseHashes('web aaa\nweb bbb\n'), null);
  assertEquals(parseHashes(''), null);
});

Deno.test('changedServices names the services a container of which was made from another', () => {
  const now = new Map([
    ['web', 'two'],
    ['db', 'one'],
    ['job', 'one'],
  ]);

  assertEquals(
    changedServices(now, [
      container('web', 'one'),
      container('db', 'one'),
      container('db', 'zero'),
      // No label says what it was made from, so nothing is claimed.
      container('job'),
      container('stray', 'one'),
    ]),
    ['db', 'web'],
  );
});
