import { isAbsolute, join } from '@std/path';
import { operation, reject, type RejectionError } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';

type Agent = 'claude' | 'codex';

export type SkillDestination = {
  agent: Agent;
  path: string;
  status: 'installed' | 'updated' | 'unchanged';
};

export type SkillInstallOutput = { destinations: SkillDestination[] };

type InstallInput = {
  // The user's home folder; Claude Code's skills live under it.
  home: string | undefined;
  // Codex's own folder, when it is not `.codex` under the home.
  codexHome: string | undefined;
};

type Target = { agent: Agent; path: string };

// The skill ships inside Ace: `deno compile --include skills/ace/SKILL.md` puts it in the binary,
// and a source checkout reads the same file next to this module.
const skillFile = new URL('../../../skills/ace/SKILL.md', import.meta.url);

/**
 * Skills.Install: writes the built-in skill into the Claude Code and Codex skill roots.
 * Idempotent; it updates a copy it wrote before, replaces a link to an Ace skill (how earlier
 * versions installed it), and never touches anything else: a destination holding other content is
 * refused and the other root still installs.
 *
 * @returns Each destination with what was done there: installed, updated or unchanged.
 * @error `skill_install_home_required`: no home folder was given.
 * @error `skill_install_root_invalid`: the home or the Codex folder is not an absolute path.
 * @error `skill_install_source_missing`: this Ace has no skill file to install.
 * @error `skill_install_root_unusable` (`agent`, `root`): the agent's skills folder cannot be made.
 * @error `skill_install_conflict` (`agent`, `path`): the destination holds what Ace did not write.
 */
export function createInstall({ trace }: { trace: Trace }) {
  return operation({
    name: 'Skills.Install',
    trace,
    validate,

    async process(_input: InstallInput, { skill, targets }): Promise<SkillInstallOutput> {
      const destinations: SkillDestination[] = [];
      const refusals: RejectionError[] = [];

      for (const { agent, path } of targets) {
        const installed = await installInto({ agent, path, skill });

        if ('id' in installed) {
          refusals.push(installed);
        } else {
          destinations.push(installed);
        }
      }

      // Known only once every root was tried: one that refuses does not stop the other.
      if (refusals.length) {
        return reject(...refusals);
      }

      return { destinations };
    },
  });

  async function validate({
    home,
    codexHome,
  }: InstallInput): Promise<{ skill: string; targets: Target[] }> {
    if (!home) {
      return reject('skill_install_home_required');
    }

    const codexRoot = codexHome || join(home, '.codex');

    if (!isAbsolute(home) || !isAbsolute(codexRoot)) {
      return reject('skill_install_root_invalid');
    }

    const skill = await Deno.readTextFile(skillFile).catch(() => null);

    if (skill === null) {
      return reject('skill_install_source_missing');
    }

    return {
      skill,
      targets: [
        { agent: 'claude', path: join(home, '.claude', 'skills', 'ace') },
        { agent: 'codex', path: join(codexRoot, 'skills', 'ace') },
      ],
    };
  }
}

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
}: Target & { skill: string }): Promise<SkillDestination | RejectionError> {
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
    return { id: 'skill_install_root_unusable', agent, root };
  }

  const ours = existing !== 'absent' && existing !== 'other' && (await isAceSkill(path));

  if (existing !== 'absent' && !ours) {
    return { id: 'skill_install_conflict', agent, path };
  }

  const file = join(path, 'SKILL.md');

  if (existing === 'directory' && (await Deno.readTextFile(file)) === skill) {
    return { agent, path, status: 'unchanged' };
  }

  // Removing a link removes only the link, never the checkout it points to.
  if (existing === 'link') {
    await Deno.remove(path);
  }

  await Deno.mkdir(path, { recursive: true });
  await Deno.writeTextFile(file, skill);

  return { agent, path, status: existing === 'directory' ? 'updated' : 'installed' };
}
