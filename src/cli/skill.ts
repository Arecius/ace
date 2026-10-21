import { fromFileUrl, isAbsolute, join } from '@std/path';
import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';

type Agent = 'claude' | 'codex';

export type SkillDestination = {
  agent: Agent;
  path: string;
  status: 'installed' | 'unchanged';
};

export type SkillInstallOutput = { source: string; destinations: SkillDestination[] };

type SkillInstall = {
  home: string | undefined;
  codexHome: string | undefined;
  runner: ProcessRunner;
  signal: AbortSignal;
  output?: (text: string) => void;
};

// The canonical skill lives in the checkout that holds this module, so the link follows
// `git pull` and works however `ace` was reached (direct path or an installed symlink).
const skillDirectory = fromFileUrl(new URL('../../skills/ace', import.meta.url));

// `ace skill install [--json]`: links the canonical skill into the Claude Code and Codex skill
// roots. Idempotent, and never replaces anything it did not create: a destination holding a
// file, a directory or a link to somewhere else is reported and the other root still installs.
export async function runSkillInstall({
  home,
  codexHome,
  runner,
  signal,
  output,
}: SkillInstall): Promise<OperationResult<SkillInstallOutput>> {
  if (!home) {
    return fail('skill_install_home_required');
  }

  const codexRoot = codexHome || join(home, '.codex');

  if (!isAbsolute(home) || !isAbsolute(codexRoot)) {
    return fail('skill_install_root_invalid');
  }

  const source = await Deno.realPath(skillDirectory).catch(() => null);

  if (source === null || !(await Deno.stat(join(source, 'SKILL.md')).catch(() => null))?.isFile) {
    return fail('skill_install_source_missing');
  }

  const targets: Array<{ agent: Agent; path: string }> = [
    { agent: 'claude', path: join(home, '.claude', 'skills', 'ace') },
    { agent: 'codex', path: join(codexRoot, 'skills', 'ace') },
  ];

  const destinations: SkillDestination[] = [];
  const conflicts: string[] = [];

  for (const { agent, path } of targets) {
    const root = join(path, '..');

    const existing = await Deno.lstat(path).catch((error) => {
      if (error instanceof Deno.errors.NotFound) {
        return null;
      }

      // A file where the skills folder should be.
      if (error instanceof Deno.errors.NotADirectory) {
        return 'unusable' as const;
      }

      throw error;
    });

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
      conflicts.push(`skill_install_root_unusable:${agent}:${root}`);
    } else if (existing === null) {
      // Deno.symlink demands write access to its target, which is the source checkout. The
      // trusted /bin/ln needs only the destination write grant.
      const linked = await runner.run({
        executable: '/bin/ln',
        argv: ['-s', source, path],
        cwd: '/',
        env: {},
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 10000,
        signal,
      });

      if (!linked.success) {
        return linked;
      }

      if (!processSucceeded(linked.data)) {
        return failWithDetails('skill_install_link_failed', linked.data);
      }

      output?.(`skill install: linked ${path} -> ${source}\n`);
      destinations.push({ agent, path, status: 'installed' });
    } else if (existing.isSymlink && (await Deno.realPath(path).catch(() => null)) === source) {
      output?.(`skill install: ${path} already links to ${source}\n`);
      destinations.push({ agent, path, status: 'unchanged' });
    } else {
      output?.(`skill install: refusing ${path}: already exists and is not a link to ${source}\n`);
      conflicts.push(`skill_install_conflict:${agent}:${path}`);
    }
  }

  return conflicts.length ? fail(...conflicts) : succeed({ source, destinations });
}
