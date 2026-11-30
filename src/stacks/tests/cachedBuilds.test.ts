import { assertEquals } from '@std/assert';
import { parseCachedBuilds } from '@/stacks/lib/cachedBuilds.ts';

const hash = 'a'.repeat(32);
const other = '0123456789abcdef0123456789abcdef';

Deno.test('parseCachedBuilds reads the hash and the seconds of each build tag', () => {
  assertEquals(
    [...parseCachedBuilds(`${hash}-12s\n${other}-3s\n`)],
    [
      [hash, { tag: `${hash}-12s`, seconds: 12 }],
      [other, { tag: `${other}-3s`, seconds: 3 }],
    ],
  );
});

Deno.test('parseCachedBuilds skips tags that are not a build of this size', () => {
  const tags = [
    'latest',
    '<none>',
    '',
    `${'b'.repeat(31)}-5s`,
    `${'b'.repeat(33)}-5s`,
    `${hash}-5`,
    `${'G'.repeat(32)}-5s`,
    `  ${hash}-7s  `,
  ].join('\n');

  assertEquals([...parseCachedBuilds(tags)], [[hash, { tag: `${hash}-7s`, seconds: 7 }]]);
});
