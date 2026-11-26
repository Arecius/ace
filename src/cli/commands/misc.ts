import { runDoctor } from '../doctor.ts';
import { runSkillInstall } from '../skill.ts';
import type { Call, Outcome } from './call.ts';

// `ace doctor`: reports tools, workspaces, orphan stacks and bad markers.
export async function doctorCommand(call: Call): Promise<Outcome> {
  const { cwd, trace, runner, signal, probe, now, complete } = call;

  call.performs('Diagnostics.Doctor');

  return complete(await runDoctor({ cwd, trace, runner, signal, probe, now }));
}

// `ace skill install`: the skill roots belong to the user, not to a project or workspace.
export async function skillCommand(call: Call): Promise<Outcome> {
  const { trace, complete } = call;

  call.performs('Skills.Install');

  return complete(
    await runSkillInstall({
      home: Deno.env.get('HOME'),
      codexHome: Deno.env.get('CODEX_HOME'),
      trace,
    }),
  );
}
