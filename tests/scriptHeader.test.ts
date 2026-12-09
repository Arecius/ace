import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { readHeader } from '@/deploys/queries/readHeader.ts';
import { testRoot } from './helpers/testRoot.ts';

async function inFolder<T>(body: (folder: string) => Promise<T>): Promise<T> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'header-' });

  try {
    return await body(folder);
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

const encoded = (text: string) => new TextEncoder().encode(text);

function headerOf(bytes: Uint8Array) {
  return inFolder(async (folder) => {
    const path = join(folder, 'script');

    await Deno.writeFile(path, bytes);

    return readHeader(path);
  });
}

const help = (summary: string, text = summary) => ({ help: { summary, text }, readable: true });
const noHelp = { help: null, readable: true };

Deno.test('the header is the first comment block after the shebang', async () => {
  const script = [
    '#!/usr/bin/env bash',
    '# ace: Back up the database and settings to the server.',
    '#',
    '# Usage: ace ops homelab backup -- [--full]',
    '#   Needs DEPLOY_HOST in .env.deploy.',
    'set -eu',
    '# This comment is the code, not the help.',
  ].join('\n');

  assertEquals(
    await headerOf(encoded(script)),
    help(
      'Back up the database and settings to the server.',
      [
        'Back up the database and settings to the server.',
        '',
        'Usage: ace ops homelab backup -- [--full]',
        '  Needs DEPLOY_HOST in .env.deploy.',
      ].join('\n'),
    ),
  );
});

Deno.test('a script without a shebang has its header on line one', async () => {
  assertEquals(await headerOf(encoded('# ace: No shebang.\necho hi\n')), help('No shebang.'));
});

Deno.test('a blank line after the shebang means no help', async () => {
  assertEquals(await headerOf(encoded('#!/bin/sh\n\n# ace: Too late.\n')), noHelp);
});

Deno.test('the summary must come first in the block', async () => {
  assertEquals(await headerOf(encoded('#!/bin/sh\n# note\n# ace: Too late.\n')), noHelp);
});

Deno.test('an empty summary means no help', async () => {
  for (const line of ['# ace:', '# ace: ', '# ace:    ', '#ace: Close, but no.']) {
    assertEquals(await headerOf(encoded(`#!/bin/sh\n${line}\n`)), noHelp, line);
  }
});

Deno.test('a CRLF script keeps its help without the carriage returns', async () => {
  assertEquals(
    await headerOf(encoded('#!/bin/sh\r\n# ace: Windows editor.\r\n# More.\r\necho hi\r\n')),
    help('Windows editor.', 'Windows editor.\nMore.'),
  );
});

Deno.test('the block ends at the first line that is not a comment', async () => {
  assertEquals(
    await headerOf(encoded('#!/bin/sh\n# ace: First.\n# Second.\n\n# Third.\n')),
    help('First.', 'First.\nSecond.'),
  );

  assertEquals(
    await headerOf(encoded('#!/bin/sh\n# ace: First.\n  # Indented is code.\n')),
    help('First.'),
  );
});

Deno.test('a file without a final newline keeps its last line', async () => {
  assertEquals(
    await headerOf(encoded('# ace: One line, no newline.')),
    help('One line, no newline.'),
  );
});

Deno.test('any language with # comments works', async () => {
  assertEquals(
    await headerOf(encoded('#!/usr/bin/env python3\n# ace: From Python.\nimport sys\n')),
    help('From Python.'),
  );

  assertEquals(
    await headerOf(encoded('#!/usr/bin/env ruby\n# ace: From Ruby.\nputs 1\n')),
    help('From Ruby.'),
  );
});

Deno.test('a language with other comments has no help', async () => {
  assertEquals(await headerOf(encoded('#!/usr/bin/env node\n// ace: From Node.\n')), noHelp);
});

Deno.test('a binary file counts as no help', async () => {
  const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0xff, 0xfe, 0, 10, 0]);

  assertEquals(await headerOf(elf), noHelp);
  assertEquals(await headerOf(new Uint8Array()), noHelp);
  assertEquals(await headerOf(encoded('#!/bin/sh\n# ace: Has a\0NUL.\n')), noHelp);
});

Deno.test('bytes that are not UTF-8 in the block count as no help', async () => {
  const bad = new Uint8Array([...encoded('#!/bin/sh\n# ace: caf'), 0xe9, 10]);

  assertEquals(await headerOf(bad), noHelp);
});

Deno.test('a payload after the block leaves the help alone', async () => {
  const selfExtracting = new Uint8Array([
    ...encoded('#!/bin/sh\n# ace: Unpacks itself.\nexit 0\n'),
    0xff,
    0xfe,
    0,
    0xc3,
    10,
  ]);

  assertEquals(await headerOf(selfExtracting), help('Unpacks itself.'));
});

Deno.test('only a bounded prefix is read', async () => {
  const long = `# ace: Long.\n${'# line\n'.repeat(100000)}`;
  const { help: found } = await headerOf(encoded(long));

  assertEquals(found?.summary, 'Long.');
  assertEquals((found?.text.length ?? Infinity) <= 65536, true);
  assertEquals(found?.text.endsWith('line'), true);

  // A summary that does not end inside the prefix cannot be told from a truncated one.
  assertEquals(await headerOf(encoded(`# ace: ${'x'.repeat(70000)}\n`)), noHelp);
});

Deno.test('terminal control characters never reach the help', async () => {
  const script =
    '#!/bin/sh\n# ace: \u001b[31mRed\u0007 text\u009b.\n# \u001b]0;title\u0007Next\tline.\n';

  assertEquals(
    await headerOf(encoded(script)),
    help('[31mRed text.', '[31mRed text.\n]0;titleNext\tline.'),
  );
});

Deno.test('a missing file, a folder and an unreadable file are unreadable', async () => {
  const unreadable = { help: null, readable: false };

  await inFolder(async (folder) => {
    assertEquals(await readHeader(join(folder, 'absent')), unreadable);
    assertEquals(await readHeader(folder), unreadable);

    const locked = join(folder, 'locked');

    await Deno.writeTextFile(locked, '# ace: Locked.\n');
    await Deno.chmod(locked, 0o000);

    // Root reads a file of mode 000, so this holds for an ordinary user alone.
    const refused = await Deno.readFile(locked).then(
      () => false,
      () => true,
    );

    if (refused) {
      assertEquals(await readHeader(locked), unreadable);
    }
  });
});

Deno.test('a FIFO does not hang the reader', async () => {
  await inFolder(async (folder) => {
    const path = join(folder, 'pipe');

    await new Deno.Command('/bin/sh', { args: ['-c', 'mkfifo "$0"', path] }).output();

    assertEquals(await readHeader(path), { help: null, readable: false });
  });
});

Deno.test('a link to a script reads the script', async () => {
  await inFolder(async (folder) => {
    const target = join(folder, 'target');

    await Deno.writeTextFile(target, '# ace: Through a link.\n');
    await new Deno.Command('/bin/sh', {
      args: ['-c', 'ln -s "$0" "$1"', target, join(folder, 'link')],
    }).output();

    assertEquals(await readHeader(join(folder, 'link')), help('Through a link.'));
  });
});

Deno.test(
  'a carriage return or a line separator in a summary is dropped like any control',
  async () => {
    assertEquals(await headerOf(encoded('#!/bin/sh\n# ace: Back\rup.\necho\n')), help('Backup.'));
    assertEquals(await headerOf(encoded('#!/bin/sh\n# ace: Back\u2028up.\n')), help('Backup.'));
    assertEquals(await headerOf(encoded('#!/bin/sh\n# ace: Back\u2029up.\n')), help('Backup.'));

    assertEquals(
      await headerOf(encoded('#!/bin/sh\n# ace: Back up.\n# Then\u2028rest.\n')),
      help('Back up.', 'Back up.\nThenrest.'),
    );
  },
);

Deno.test('a summary of nothing but controls is no help', async () => {
  assertEquals(await headerOf(encoded('#!/bin/sh\n# ace: \r\u2028\u0007\n')), noHelp);
});
