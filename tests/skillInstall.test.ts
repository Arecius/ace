import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { Install } from '@/skills/operations/install.ts';
import { resultOf } from './helpers/result.ts';
import { skillFiles } from './helpers/skillFiles.ts';
import { denoBinDir, ownFolders, testRoot } from './helpers/testRoot.ts';

const TEST_ROOT = join(testRoot, 'skill-install');
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const SKILL_SOURCE = join(PROJECT, 'skills', 'ace');
const LAUNCHER = join(PROJECT, 'bin', 'ace');
// Deno's own directory plus system tools only, as the launcher tests do.
const PATH = `${denoBinDir}:/bin:/usr/bin`;

async function fresh(name: string): Promise<string> {
  const dir = join(TEST_ROOT, name);

  await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  await Deno.mkdir(dir, { recursive: true });

  return dir;
}

// The outer test may not write to the checkout, and Deno.symlink needs write access to its
// target, so fixture links are created with the same /bin/ln the command itself uses.
async function link(target: string, destination: string): Promise<void> {
  await Deno.mkdir(join(destination, '..'), { recursive: true });

  const { code } = await new Deno.Command('/bin/ln', {
    args: ['-s', target, destination],
  }).output();

  assertEquals(code, 0);
}

function install(home: string | undefined, codexHome?: string) {
  return resultOf(() => Install.execute({ home, codexHome }));
}

const SKILL = await skillFiles(SKILL_SOURCE);
const SKILL_TEXT = SKILL['SKILL.md'];
const REFERENCES = Object.keys(SKILL).filter((path) => path !== 'SKILL.md');
// The first line of every reference file: what says that Ace wrote it.
const MARK = '<!-- Part of the ace skill:';

// A real folder (not a link) holding the built-in skill and nothing else.
async function copied(path: string): Promise<boolean> {
  try {
    if ((await Deno.lstat(path)).isSymlink) {
      return false;
    }

    const files = await skillFiles(path);

    return (
      Object.keys(files).length === Object.keys(SKILL).length &&
      Object.entries(SKILL).every(([name, text]) => files[name] === text)
    );
  } catch {
    return false;
  }
}

Deno.test('[skill] writes the built-in skill into both agent roots', async () => {
  const home = await fresh('both');
  const result = await install(home);

  assert(result.success, JSON.stringify(result));
  assertEquals(result.data.destinations, [
    { agent: 'claude', path: join(home, '.claude', 'skills', 'ace'), status: 'installed' },
    { agent: 'codex', path: join(home, '.codex', 'skills', 'ace'), status: 'installed' },
  ]);

  assert(await copied(join(home, '.claude', 'skills', 'ace')));
  assert(await copied(join(home, '.codex', 'skills', 'ace')));
});

Deno.test('[skill] a rerun leaves an up-to-date copy untouched', async () => {
  const home = await fresh('rerun');

  await install(home);

  const file = join(home, '.claude', 'skills', 'ace', 'SKILL.md');
  const before = await Deno.lstat(file);
  const result = await install(home);

  assert(result.success);
  assertEquals(
    result.data.destinations.map((destination) => destination.status),
    ['unchanged', 'unchanged'],
  );

  assertEquals((await Deno.lstat(file)).mtime, before.mtime);
});

Deno.test('[skill] an older copy of the Ace skill is updated', async () => {
  const home = await fresh('update');
  const claude = join(home, '.claude', 'skills', 'ace');

  await Deno.mkdir(claude, { recursive: true });
  await Deno.writeTextFile(
    join(claude, 'SKILL.md'),
    '---\nname: ace\ndescription: old\n---\nold\n',
  );

  const result = await install(home);

  assert(result.success, JSON.stringify(result));
  assertEquals(
    result.data.destinations.map((destination) => destination.status),
    ['updated', 'installed'],
  );

  assert(await copied(claude));
});

Deno.test('[skill] a copy with a missing or an edited reference is written again', async () => {
  const home = await fresh('references-differ');
  const claude = join(home, '.claude', 'skills', 'ace');
  const codex = join(home, '.codex', 'skills', 'ace');

  await install(home);
  await Deno.remove(join(claude, 'references', 'setup.md'));
  await Deno.writeTextFile(join(codex, 'references', 'setup.md'), `${MARK} -->\nedited\n`);

  const result = await install(home);

  assert(result.success, JSON.stringify(result));
  assertEquals(
    result.data.destinations.map((destination) => destination.status),
    ['updated', 'updated'],
  );

  assert(await copied(claude));
  assert(await copied(codex));
});

Deno.test('[skill] a reference that this version no longer ships is removed', async () => {
  const home = await fresh('retired-reference');
  const claude = join(home, '.claude', 'skills', 'ace');

  await install(home);
  await Deno.writeTextFile(join(claude, 'references', 'retired.md'), `${MARK} -->\nold topic\n`);

  const result = await install(home);

  assert(result.success, JSON.stringify(result));
  assertEquals(
    result.data.destinations.map((destination) => destination.status),
    ['updated', 'unchanged'],
  );

  assert(await copied(claude));
});

Deno.test('[skill] what Ace did not write under references is refused intact', async () => {
  const home = await fresh('foreign-reference');
  const claude = join(home, '.claude', 'skills', 'ace');
  const codex = join(home, '.codex', 'skills', 'ace');

  const refused = [
    { id: 'skill_install_conflict', agent: 'claude', path: claude },
    { id: 'skill_install_conflict', agent: 'codex', path: codex },
  ];

  await install(home);

  // A file of the user's own, and one under a shipped name without Ace's first line.
  await Deno.writeTextFile(join(claude, 'references', 'notes.md'), 'mine');
  await Deno.writeTextFile(join(codex, 'references', 'setup.md'), 'mine');

  assertEquals((await install(home)).errors, refused);
  assertEquals(await Deno.readTextFile(join(claude, 'references', 'notes.md')), 'mine');
  assertEquals(await Deno.readTextFile(join(codex, 'references', 'setup.md')), 'mine');

  // A folder inside references, and references that is a link to a folder of the user's.
  await Deno.remove(join(claude, 'references', 'notes.md'));
  await Deno.mkdir(join(claude, 'references', 'mine'));
  await Deno.remove(join(codex, 'references'), { recursive: true });
  await Deno.mkdir(join(home, 'elsewhere'));
  await link(join(home, 'elsewhere'), join(codex, 'references'));

  assertEquals((await install(home)).errors, refused);
  assert((await Deno.lstat(join(claude, 'references', 'mine'))).isDirectory);
  assertEquals(await Array.fromAsync(Deno.readDir(join(home, 'elsewhere'))), []);
});

Deno.test('[skill] CODEX_HOME replaces the default codex root', async () => {
  const home = await fresh('codex-home');
  const codexHome = join(home, 'custom-codex');
  const result = await install(home, codexHome);

  assert(result.success);
  assert(await copied(join(codexHome, 'skills', 'ace')));
  await Deno.lstat(join(home, '.codex')).then(
    () => assert(false, 'default codex root must not be created'),
    (error) => assert(error instanceof Deno.errors.NotFound),
  );
});

Deno.test(
  '[skill] a link to an Ace skill (how earlier versions installed it) becomes a copy',
  async () => {
    const home = await fresh('old-links');
    const hop = join(home, 'hop');

    await link(SKILL_SOURCE, hop);
    await link(hop, join(home, '.claude', 'skills', 'ace'));
    await link(SKILL_SOURCE, join(home, '.codex', 'skills', 'ace'));

    const result = await install(home);

    assert(result.success, JSON.stringify(result));
    assertEquals(
      result.data.destinations.map((destination) => destination.status),
      ['installed', 'installed'],
    );

    assert(await copied(join(home, '.claude', 'skills', 'ace')));
    assert(await copied(join(home, '.codex', 'skills', 'ace')));
    // Only the links were removed: the checkout's skill and the intermediate link remain.
    assertEquals(await Deno.readTextFile(join(SKILL_SOURCE, 'SKILL.md')), SKILL_TEXT);
    assert((await Deno.lstat(hop)).isSymlink);
  },
);

Deno.test(
  '[skill] a foreign file is refused and left untouched, the other root still installs',
  async () => {
    const home = await fresh('foreign-file');
    const claude = join(home, '.claude', 'skills', 'ace');

    await Deno.mkdir(join(claude, '..'), { recursive: true });
    await Deno.writeTextFile(claude, 'mine');

    const result = await install(home);

    assert(!result.success);
    assertEquals(result.errors, [{ id: 'skill_install_conflict', agent: 'claude', path: claude }]);
    assertEquals(await Deno.readTextFile(claude), 'mine');
    assert(await copied(join(home, '.codex', 'skills', 'ace')));
  },
);

Deno.test('[skill] a folder holding another skill or extra files is refused intact', async () => {
  const home = await fresh('foreign-dir');
  const claude = join(home, '.claude', 'skills', 'ace');
  const codex = join(home, '.codex', 'skills', 'ace');

  await Deno.mkdir(claude, { recursive: true });
  await Deno.writeTextFile(join(claude, 'SKILL.md'), '---\nname: other\n---\nother skill\n');
  await Deno.mkdir(codex, { recursive: true });
  await Deno.writeTextFile(join(codex, 'SKILL.md'), SKILL_TEXT);
  await Deno.writeTextFile(join(codex, 'notes.md'), 'mine');

  const result = await install(home);

  assert(!result.success);
  assertEquals(result.errors, [
    { id: 'skill_install_conflict', agent: 'claude', path: claude },
    { id: 'skill_install_conflict', agent: 'codex', path: codex },
  ]);

  assertStringIncludes(await Deno.readTextFile(join(claude, 'SKILL.md')), 'other skill');
  assertEquals(await Deno.readTextFile(join(codex, 'notes.md')), 'mine');
});

Deno.test('[skill] a link to somewhere else, even a dangling one, is a conflict', async () => {
  const home = await fresh('foreign-link');
  const elsewhere = join(home, 'elsewhere');

  await Deno.mkdir(elsewhere);
  await link(elsewhere, join(home, '.claude', 'skills', 'ace'));
  await link(join(home, 'missing'), join(home, '.codex', 'skills', 'ace'));

  const result = await install(home);

  assert(!result.success);
  assertEquals(result.errors, [
    { id: 'skill_install_conflict', agent: 'claude', path: join(home, '.claude', 'skills', 'ace') },
    { id: 'skill_install_conflict', agent: 'codex', path: join(home, '.codex', 'skills', 'ace') },
  ]);

  assertEquals(await Deno.readLink(join(home, '.claude', 'skills', 'ace')), elsewhere);
});

Deno.test(
  '[skill] a skills folder that is a dangling link or a file is refused; the other root installs',
  async () => {
    const home = await fresh('unusable-root');
    const claudeRoot = join(home, '.claude', 'skills');
    const codexRoot = join(home, '.codex', 'skills');

    await link(join(home, 'moved', 'skills'), claudeRoot);

    let result = await install(home);

    assert(!result.success);
    assertEquals(result.errors, [
      { id: 'skill_install_root_unusable', agent: 'claude', root: claudeRoot },
    ]);

    assertEquals(await Deno.readLink(claudeRoot), join(home, 'moved', 'skills'));
    assert(await copied(join(codexRoot, 'ace')));

    await Deno.remove(join(home, '.codex'), { recursive: true });
    await Deno.mkdir(join(home, '.codex'));
    await Deno.writeTextFile(codexRoot, 'mine');

    result = await install(home);

    assert(!result.success);
    assertEquals(result.errors, [
      { id: 'skill_install_root_unusable', agent: 'claude', root: claudeRoot },
      { id: 'skill_install_root_unusable', agent: 'codex', root: codexRoot },
    ]);

    assertEquals(await Deno.readTextFile(codexRoot), 'mine');
  },
);

Deno.test('[skill] once the conflict is removed a rerun completes the install', async () => {
  const home = await fresh('resolve-conflict');
  const claude = join(home, '.claude', 'skills', 'ace');

  await Deno.mkdir(claude, { recursive: true });
  await Deno.writeTextFile(join(claude, 'other.md'), 'mine');
  assert(!(await install(home)).success);

  await Deno.remove(claude, { recursive: true });

  const result = await install(home);

  assert(result.success, JSON.stringify(result));
  assertEquals(
    result.data.destinations.map((destination) => destination.status),
    ['installed', 'unchanged'],
  );
});

Deno.test(
  '[skill] a missing HOME or a relative CODEX_HOME is rejected before any write',
  async () => {
    const home = await fresh('bad-roots');

    assertEquals((await install(undefined)).errors, [{ id: 'skill_install_home_required' }]);
    assertEquals((await install(home, 'relative/codex')).errors, [
      { id: 'skill_install_root_invalid' },
    ]);

    await Deno.lstat(join(home, '.claude')).then(
      () => assert(false, 'nothing may be written when the roots are invalid'),
      (error) => assert(error instanceof Deno.errors.NotFound),
    );
  },
);

// --- The real launcher, through a link to it, from another directory ---

async function dependencyCache(): Promise<string> {
  const { code, stdout } = await new Deno.Command(Deno.execPath(), {
    args: ['info', '--json'],
    stdout: 'piped',
    stderr: 'null',
  }).output();

  assertEquals(code, 0);

  return JSON.parse(new TextDecoder().decode(stdout)).denoDir;
}

async function ace(base: string, args: string[], env: Record<string, string>) {
  const bin = join(base, 'bin');
  const installed = join(bin, 'ace');

  await Deno.lstat(installed).catch(() => link(LAUNCHER, installed));

  const cwd = join(base, 'elsewhere');

  await Deno.mkdir(cwd, { recursive: true });

  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args: [installed, ...args],
    cwd,
    clearEnv: true,
    env: {
      PATH,
      DENO_DIR: await dependencyCache(),
      ...ownFolders(),
      ...env,
    },
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoder = new TextDecoder();

  return { code, stdout: decoder.decode(stdout), stderr: decoder.decode(stderr) };
}

Deno.test('[skill/launcher] works through a linked launcher from another cwd', async () => {
  const base = await fresh('launcher');
  const home = join(base, 'home');
  const codexHome = join(base, 'codex');
  const env = { HOME: home, CODEX_HOME: codexHome };

  await Deno.mkdir(home);

  const first = await ace(base, ['skill', 'install', '--json', '--quiet'], env);

  assertEquals(first.code, 0, first.stderr);

  const envelope = JSON.parse(first.stdout);

  assertEquals(envelope.operation, 'Skills.Install');
  assertEquals(envelope.result.success, true);
  assertEquals(
    envelope.result.data.destinations.map((d: { agent: string; status: string }) => [
      d.agent,
      d.status,
    ]),
    [
      ['claude', 'installed'],
      ['codex', 'installed'],
    ],
  );

  assert(await copied(join(home, '.claude', 'skills', 'ace')));
  assert(await copied(join(codexHome, 'skills', 'ace')));

  const second = await ace(base, ['skill', 'install', '--json', '--quiet'], env);

  assertEquals(second.code, 0, second.stderr);
  assertEquals(
    JSON.parse(second.stdout).result.data.destinations.map((d: { status: string }) => d.status),
    ['unchanged', 'unchanged'],
  );
});

Deno.test(
  '[skill/launcher] the default codex root is $HOME/.codex when CODEX_HOME is unset',
  async () => {
    const base = await fresh('launcher-default');
    const home = join(base, 'home');

    await Deno.mkdir(home);

    const run = await ace(base, ['skill', 'install', '--quiet'], { HOME: home });

    assertEquals(run.code, 0, run.stderr);
    assert(await copied(join(home, '.codex', 'skills', 'ace')));
  },
);

Deno.test(
  '[skill/launcher] a foreign destination exits nonzero with an actionable message',
  async () => {
    const base = await fresh('launcher-conflict');
    const home = join(base, 'home');
    const claude = join(home, '.claude', 'skills', 'ace');

    await Deno.mkdir(claude, { recursive: true });

    const human = await ace(base, ['skill', 'install'], { HOME: home });

    assertEquals(human.code, 3, human.stdout + human.stderr);
    assertStringIncludes(human.stdout, `skill_install_conflict:claude:${claude}`);
    assertStringIncludes(human.stdout, 'remove or rename');
    assert((await Deno.lstat(claude)).isDirectory);
    assert(await copied(join(home, '.codex', 'skills', 'ace')));

    const json = await ace(base, ['skill', 'install', '--json', '--quiet'], { HOME: home });

    assertEquals(json.code, 3);
    assertEquals(JSON.parse(json.stdout).result, {
      success: false,
      errors: [{ id: 'skill_install_conflict', agent: 'claude', path: claude }],
    });
  },
);

Deno.test('[skill/cli] help lists skill install and malformed forms are rejected', async () => {
  const base = await fresh('cli-args');
  const home = join(base, 'home');

  await Deno.mkdir(home);

  const help = await ace(base, ['--help'], { HOME: home });

  assertStringIncludes(help.stdout, '  skill install ');

  for (const args of [
    ['skill'],
    ['skill', 'uninstall'],
    ['skill', 'install', 'extra'],
    ['skill', 'install', '-w', 'name'],
    ['skill', 'install', '--', 'x'],
  ]) {
    const run = await ace(base, [...args, '--quiet'], { HOME: home });

    assertEquals(run.code, 2, `${args.join(' ')}: ${run.stdout}${run.stderr}`);
  }

  await Deno.lstat(join(home, '.claude')).then(
    () => assert(false, 'rejected forms must not install anything'),
    (error) => assert(error instanceof Deno.errors.NotFound),
  );
});

Deno.test('[skill/doc] the canonical skill and README document skill install', async () => {
  const readme = await Deno.readTextFile(join(PROJECT, 'README.md'));

  assertStringIncludes(Object.values(SKILL).join('\n'), '`ace skill install [--json]`');
  assertStringIncludes(readme, 'ace skill install');
});

Deno.test('[skill/doc] SKILL.md lists every reference, and every link leads somewhere', () => {
  const readWhen = SKILL_TEXT.slice(SKILL_TEXT.indexOf('\n## Read when\n'));

  const anchors = (text: string) =>
    [...text.matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
      heading
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, '')
        .replaceAll(' ', '-'),
    );

  assert(REFERENCES.length > 0, 'the skill has reference files');

  for (const reference of REFERENCES) {
    assert(readWhen.includes(`](${reference})`), `${reference} is not under Read when`);
    assert(SKILL[reference].startsWith(MARK), `${reference} does not start with Ace's line`);
  }

  for (const [file, text] of Object.entries(SKILL)) {
    for (const [, target, anchor] of text.matchAll(/\]\(([\w./-]*\.md)(?:#([\w-]+))?\)/g)) {
      const linked = join(file, '..', target);

      assert(linked in SKILL, `${file} links to ${target}, which is not in the skill`);

      if (anchor) {
        assert(anchors(SKILL[linked]).includes(anchor), `${file}: no ${target}#${anchor}`);
      }
    }
  }
});

Deno.test('[skill/launcher] the launcher grants no widening for skill install', async () => {
  const source = await Deno.readTextFile(LAUNCHER);

  // Files are unrestricted, so the install needs no grant of its own.
  assertEquals(/"\$\{1:-\}" = skill/.test(source), false);
  assertEquals(source.match(/--allow-run=[^\s\\]+/g)?.length, 1);
  assert(!source.includes('--allow-all'));
});
