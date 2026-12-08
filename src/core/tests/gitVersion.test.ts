import { assertEquals } from '@std/assert';
import { gitTooOld, minimumGitVersion, parseGitVersion } from '@/core/gitVersion.ts';

Deno.test('the version is read from what git --version prints, vendor builds included', () => {
  const printed = {
    'git version 2.34.1\n': '2.34.1',
    'git version 2.39.5 (Apple Git-154)\n': '2.39.5',
    'git version 2.36.0-rc1\n': '2.36.0',
    'git version 2.36.0.rc0\n': '2.36.0',
    'git version 2.45.2.windows.1\n': '2.45.2',
    'git version 2.36\n': '2.36',
    'hub: something else\ngit version 3.0.0\n': '3.0.0',
    'git version unknown\n': null,
    '': null,
  };

  for (const [text, version] of Object.entries(printed)) {
    assertEquals(parseGitVersion(text), version, text);
  }
});

Deno.test('a version is too old only when it is below the minimum, number by number', () => {
  assertEquals(minimumGitVersion, '2.36');

  const old = { '1.9.5': true, '2.9.0': true, '2.35.8': true };
  const supported = { '2.36': false, '2.36.0': false, '2.100.0': false, '3.0.0': false };

  for (const [version, expected] of Object.entries({ ...old, ...supported })) {
    assertEquals(gitTooOld(version), expected, version);
  }
});
