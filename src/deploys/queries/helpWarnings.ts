import { resolve } from '@std/path';
import { sourceFolder } from '@/deploys/lib/checks.ts';
import type { HelpWarning } from '@/deploys/lib/opsChecks.ts';
import { readHeader } from '@/deploys/queries/readHeader.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

// For `ace doctor`: each declared script with no help, each `argv` task with no summary.
export async function helpWarnings(context: ResolveOutput): Promise<HelpWarning[]> {
  const warnings: HelpWarning[] = [];

  for (const [environment, definition] of Object.entries(context.manifest.deploy).sort()) {
    const folder = sourceFolder(context, definition);
    const owner = { environment, task: null };

    for (const script of [definition.script, definition.status]) {
      if (script !== undefined) {
        warnings.push(...(await scriptWarning(folder, script, owner)));
      }
    }

    for (const [task, declared] of Object.entries(definition.ops).sort()) {
      if (declared.script !== undefined) {
        warnings.push(...(await scriptWarning(folder, declared.script, { environment, task })));
      } else if (declared.summary === undefined) {
        warnings.push({ environment, task, script: null, problem: 'no_summary' });
      }
    }
  }

  return warnings;
}

async function scriptWarning(
  folder: string,
  script: string,
  owner: Pick<HelpWarning, 'environment' | 'task'>,
): Promise<HelpWarning[]> {
  const { help, readable } = await readHeader(resolve(folder, script));

  if (help) {
    return [];
  }

  return [{ ...owner, script, problem: readable ? 'no_help' : 'unreadable' }];
}
