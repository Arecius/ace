import { type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import type { Trace } from '@/core/trace.ts';
import { Install, type SkillInstallOutput } from '@/skills/operations/install.ts';

type SkillInstallCommand = {
  home: string | undefined;
  codexHome: string | undefined;
  trace: Trace;
};

// `ace skill install [--json]`: the skill roots belong to the user, found from the environment.
export function runSkillInstall(
  options: SkillInstallCommand,
): Promise<OperationResult<SkillInstallOutput>> {
  const { home, codexHome, trace } = options;

  return attempt(trace, () => Install.execute({ home, codexHome }));
}
