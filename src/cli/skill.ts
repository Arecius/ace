import { isAbsolute, join } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';

type Agent = 'claude' | 'codex';

export type SkillDestination = {
  agent: Agent;
  path: string;
  status: 'installed' | 'updated' | 'unchanged';
};

export type SkillInstallOutput = { destinations: SkillDestination[] };

type SkillInstall = {
  home: string | undefined;
  codexHome: string | undefined;
  output?: (text: string) => void;
};

// The skill ships inside Ace: `deno compile --include skills/ace/SKILL.md` puts it in the binary,
// and a source checkout reads the same file next to this module.
const skillFile = new URL('../../skills/ace/SKILL.md', import.meta.url);

// A folder Ace wrote: only SKILL.md, naming the `ace` skill in its frontmatter. Anything else in
// the destination belongs to someone else and is left alone.
async function isAceSkill(directory: string): Promise<boolean> {
  try {
    const entries = await Array.fromAsync(Deno.readDir(directory));

    if (entries.length !== 1 || entries[0].name !== 'SKILL.md' || !entries[0].isFile) {
      return false;
    }

    const text = await Deno.readTextFile(join(directory, 'SKILL.md'));

    return /^---\r?\n(?:.*\r?\n)*?name:\s*ace\s*\r?\n/.test(text);
  } catch {
    return false;
  }
}

type Existing = 'absent' | 'link' | 'directory' | 'other' | 'unusable';

async function inspect(path: string): Promise<Existing> {
  try {
    const info = await Deno.lstat(path);

    if (info.isSymlink) {
      return 'link';
    }

    return info.isDirectory ? 'directory' : 'other';
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return 'absent';
    }

    // A file where the skills folder should be.
    if (error instanceof Deno.errors.NotADirectory) {
      return 'unusable';
    }

    throw error;
  }
}

// Writes the skill into one agent's skills folder; a refusal comes back as its error identifier.
async function installInto({
  agent,
  path,
  skill,
  output,
}: {
  agent: Agent;
  path: string;
  skill: string;
  output?: (text: string) => void;
}): Promise<SkillDestination | string> {
  const root = join(path, '..');
  const existing = await inspect(path);

  // The skills folder may be a link to a folder that no longer exists, or a file. It is the
  // user's, so it is reported and left alone, like a conflicting destination.
  const rootUsable =
    existing !== 'unusable' &&
    (await Deno.mkdir(root, { recursive: true }).then(
      () => true,
      () => false,
    ));

  if (!rootUsable) {
    output?.(`skill install: refusing ${root}: it is not a usable folder\n`);

    return `skill_install_root_unusable:${agent}:${root}`;
  }

  const ours = existing !== 'absent' && existing !== 'other' && (await isAceSkill(path));

  if (existing !== 'absent' && !ours) {
    output?.(`skill install: refusing ${path}: it exists and is not the Ace skill\n`);

    return `skill_install_conflict:${agent}:${path}`;
  }

  const file = join(path, 'SKILL.md');

  if (existing === 'directory' && (await Deno.readTextFile(file)) === skill) {
    output?.(`skill install: ${path} is up to date\n`);

    return { agent, path, status: 'unchanged' };
  }

  // Removing a link removes only the link, never the checkout it points to.
  if (existing === 'link') {
    await Deno.remove(path);
  }

  await Deno.mkdir(path, { recursive: true });
  await Deno.writeTextFile(file, skill);

  const status = existing === 'directory' ? 'updated' : 'installed';
  output?.(`skill install: ${status} ${path}\n`);

  return { agent, path, status };
}

// `ace skill install [--json]`: writes the built-in skill into the Claude Code and Codex skill
// roots. Idempotent; it updates a copy it wrote before, replaces a link to an Ace skill (how
// earlier versions installed it), and never touches anything else: a destination holding other
// content is reported and the other root still installs.
export async function runSkillInstall({
  home,
  codexHome,
  output,
}: SkillInstall): Promise<OperationResult<SkillInstallOutput>> {
  if (!home) {
    return fail('skill_install_home_required');
  }

  const codexRoot = codexHome || join(home, '.codex');

  if (!isAbsolute(home) || !isAbsolute(codexRoot)) {
    return fail('skill_install_root_invalid');
  }

  const skill = await Deno.readTextFile(skillFile).catch(() => null);

  if (skill === null) {
    return fail('skill_install_source_missing');
  }

  const targets: Array<{ agent: Agent; path: string }> = [
    { agent: 'claude', path: join(home, '.claude', 'skills', 'ace') },
    { agent: 'codex', path: join(codexRoot, 'skills', 'ace') },
  ];

  const destinations: SkillDestination[] = [];
  const conflicts: string[] = [];

  for (const { agent, path } of targets) {
    const installed = await installInto({ agent, path, skill, output });

    if (typeof installed === 'string') {
      conflicts.push(installed);
    } else {
      destinations.push(installed);
    }
  }

  return conflicts.length ? fail(...conflicts) : succeed({ destinations });
}
