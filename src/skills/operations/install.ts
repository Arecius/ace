import { isAbsolute, join } from '@std/path';
import { operation, reject, type RejectionError } from '@/core/operation.ts';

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

// The files of a skill folder by their path inside it, `SKILL.md` first.
type SkillFiles = Map<string, string>;

// The skill ships inside Ace: `deno compile --include skills/ace` puts the folder in the binary,
// and a source checkout reads the same folder next to this module.
const skillFolder = new URL('../../../skills/ace/', import.meta.url);

// How every reference file starts. A later version knows by it a file that an Ace wrote, so it may
// replace or remove it: these words must not change.
const REFERENCE_MARK = '<!-- Part of the ace skill:';

/**
 * Skills.Install: writes the built-in skill, `SKILL.md` and its reference files, into the Claude
 * Code and Codex skill roots.
 * Idempotent; it updates a copy it wrote before, removing the reference files this version no
 * longer has, replaces a link to an Ace skill (how earlier versions installed it), and never
 * touches anything else: a destination holding other content is refused and the other root still
 * installs.
 *
 * @returns Each destination with what was done there: installed, updated or unchanged.
 * @error `skill_install_home_required`: no home folder was given.
 * @error `skill_install_root_invalid`: the home or the Codex folder is not an absolute path.
 * @error `skill_install_source_missing`: this Ace has no skill to install.
 * @error `skill_install_root_unusable` (`agent`, `root`): the agent's skills folder cannot be made.
 * @error `skill_install_conflict` (`agent`, `path`): the destination holds what Ace did not write.
 */
export const Install = operation({
  name: 'Skills.Install',
  validate,

  process,
});

async function validate(input: InstallInput): Promise<{ skill: SkillFiles; targets: Target[] }> {
  const { home, codexHome } = input;

  if (!home) {
    return reject('skill_install_home_required');
  }

  const codexRoot = codexHome || join(home, '.codex');

  if (!isAbsolute(home) || !isAbsolute(codexRoot)) {
    return reject('skill_install_root_invalid');
  }

  const skill = await readBuiltIn().catch(() => null);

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

async function process(
  _input: InstallInput,
  { skill, targets }: Awaited<ReturnType<typeof validate>>,
): Promise<SkillInstallOutput> {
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
}

async function readBuiltIn(): Promise<SkillFiles> {
  const core = await Deno.readTextFile(new URL('SKILL.md', skillFolder));
  const skill: SkillFiles = new Map([['SKILL.md', core]]);

  for await (const { name } of Deno.readDir(new URL('references/', skillFolder))) {
    if (name.endsWith('.md')) {
      const text = await Deno.readTextFile(new URL(`references/${name}`, skillFolder));

      skill.set(join('references', name), text);
    }
  }

  return skill;
}

// What a folder holds when an Ace wrote it: `SKILL.md` naming the `ace` skill in its frontmatter
// and, from the versions that have them, a `references` folder of files that start with Ace's mark.
// With anything else in it the folder belongs to someone else, and this is null.
async function readAceSkill(directory: string): Promise<SkillFiles | null> {
  const found: SkillFiles = new Map();

  try {
    for await (const entry of Deno.readDir(directory)) {
      if (entry.name === 'SKILL.md' && entry.isFile) {
        const text = await Deno.readTextFile(join(directory, entry.name));

        if (!/^---\r?\n(?:.*\r?\n)*?name:\s*ace\s*\r?\n/.test(text)) {
          return null;
        }

        found.set(entry.name, text);
      } else if (entry.name === 'references' && entry.isDirectory) {
        for await (const reference of Deno.readDir(join(directory, entry.name))) {
          const file = join(entry.name, reference.name);
          const text = reference.isFile ? await Deno.readTextFile(join(directory, file)) : '';

          if (!text.startsWith(REFERENCE_MARK)) {
            return null;
          }

          found.set(file, text);
        }
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }

  return found.has('SKILL.md') ? found : null;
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
async function installInto(
  input: Target & { skill: SkillFiles },
): Promise<SkillDestination | RejectionError> {
  const { agent, path, skill } = input;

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

  const found = existing === 'directory' || existing === 'link' ? await readAceSkill(path) : null;

  if (existing !== 'absent' && !found) {
    return { id: 'skill_install_conflict', agent, path };
  }

  // Removing a link removes only the link, never the checkout it points to: what was read through
  // it is not what the new folder holds.
  if (existing === 'link') {
    await Deno.remove(path);
  }

  const held: SkillFiles = existing === 'directory' && found ? found : new Map();
  const written = [...skill].filter(([file, text]) => held.get(file) !== text);
  const retired = [...held.keys()].filter((file) => !skill.has(file));

  if (existing === 'directory' && !written.length && !retired.length) {
    return { agent, path, status: 'unchanged' };
  }

  // `SKILL.md` comes first, so a run that is cut short leaves a folder a rerun still knows.
  for (const [file, text] of written) {
    await Deno.mkdir(join(path, file, '..'), { recursive: true });
    await Deno.writeTextFile(join(path, file), text);
  }

  for (const file of retired) {
    await Deno.remove(join(path, file));
  }

  return { agent, path, status: existing === 'directory' ? 'updated' : 'installed' };
}
