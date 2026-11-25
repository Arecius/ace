import { attempt, type OperationResult } from '@/core/operation.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createInstall, type SkillInstallOutput } from '@/skills/operations/install.ts';

// `ace skill install [--json]`: the skill roots belong to the user, found from the environment.
export function runSkillInstall({
  home,
  codexHome,
  trace,
}: {
  home: string | undefined;
  codexHome: string | undefined;
  trace: Trace;
}): Promise<OperationResult<SkillInstallOutput>> {
  return attempt(trace, () => createInstall({ trace }).execute({ home, codexHome }));
}
